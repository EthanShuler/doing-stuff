import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { RealtimeChannel } from '@supabase/supabase-js'
import type { Profile } from '../types'
import { supabase } from '../lib/supabase'

// Shared machinery for a feature's space-scoped data store. Every store hook
// (useActivityStore, useTierListStore, …) follows the same shape:
//   • fetch one full snapshot of its tables on load,
//   • stream the partner's edits in over one realtime channel,
//   • refetch the snapshot when a dropped channel rejoins.
// The domain-specific parts (row mappers, actions, seed data) stay in each
// feature's store; this module owns the plumbing they all repeat.

/** Human-readable message for a failed store action. */
export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : 'Something went wrong.'

// --- Keyless-mode seed identities: every feature's in-memory seed shares the
//     same two demo members, with the first one acting as the signed-in user. ---

export const SEED_SELF_ID = 'u1'
export const SEED_PROFILES: Profile[] = [
  { id: 'u1', email: 'avery@example.com', displayName: 'Avery' },
  { id: 'u2', email: 'jordan@example.com', displayName: 'Jordan' },
]

// --- Profiles: every store fetches the same co-member identities. ---

export type ProfileRow = { id: string; email: string | null; display_name: string | null }
export const toProfile = (r: ProfileRow): Profile => ({ id: r.id, email: r.email, displayName: r.display_name })
export const PROFILE_COLUMNS = 'id,email,display_name'

/** One membership row's name: what that person goes by in ONE space
 *  (`space_members.display_name`; null/blank = their profile name). */
export type SpaceNameRow = { user_id: string; display_name: string | null }

/** Profiles as one space shows them: a member with a name of their own in
 *  that space gets it in place of their profile name. Everyone else — and
 *  anyone not in `members` — is returned untouched. */
export function withSpaceNames(profiles: readonly Profile[], members: readonly SpaceNameRow[]): Profile[] {
  const names = new Map<string, string>()
  for (const m of members) {
    const name = m.display_name?.trim()
    if (name) names.set(m.user_id, name)
  }
  return profiles.map((p) => {
    const name = names.get(p.id)
    return name ? { ...p, displayName: name } : p
  })
}

/** The people of one space: every profile the viewer can read (RLS: self +
 *  co-members of ANY space), named as THIS space names them, plus this
 *  space's member ids in join order. Throws on a failed query. */
export async function fetchSpacePeople(spaceId: string): Promise<{ profiles: Profile[]; memberIds: string[] }> {
  if (!supabase) throw new Error('fetchSpacePeople needs Supabase')
  const [profs, members] = await Promise.all([
    supabase.from('profiles').select(PROFILE_COLUMNS),
    supabase.from('space_members').select('user_id,display_name,created_at').eq('space_id', spaceId).order('created_at'),
  ])
  if (profs.error) throw profs.error
  if (members.error) throw members.error
  const rows = members.data as SpaceNameRow[]
  return {
    profiles: withSpaceNames((profs.data as ProfileRow[]).map(toProfile), rows),
    memberIds: rows.map((m) => m.user_id),
  }
}

// --- List-state helpers keyed by row id. Used both by realtime handlers
//     (which makes echoes of this client's own writes idempotent) and by
//     optimistic local updates. ---

export const upsertById = <T extends { id: string }>(set: Dispatch<SetStateAction<T[]>>, item: T) =>
  set((prev) =>
    prev.some((x) => x.id === item.id)
      ? prev.map((x) => (x.id === item.id ? item : x))
      : [...prev, item],
  )

export const removeById = <T extends { id: string }>(set: Dispatch<SetStateAction<T[]>>, id: string) =>
  set((prev) => (prev.some((x) => x.id === id) ? prev.filter((x) => x.id !== id) : prev))

/** Stable client ids for seed-mode edits (in-memory fallback only). */
export function idFactory(prefix: string, start: number): () => string {
  let counter = start
  return () => {
    counter += 1
    return `${prefix}${counter}`
  }
}

/**
 * Subscribe one table's INSERT/UPDATE/DELETE events into a list state.
 * INSERT/UPDATE are filtered to the space server-side. DELETE can't be —
 * Postgres puts only the primary key in the replicated old record — so we
 * listen unfiltered and drop the id if we happen to hold it. Pass a custom
 * `upsert` when the row's logical identity isn't its id (e.g. tier placements
 * are unique per (itemId, userId), so an optimistic write and its realtime
 * echo may carry different row ids for the same ranking).
 */
export function syncTable<Row extends object, T extends { id: string }>(
  channel: RealtimeChannel,
  spaceFilter: string,
  table: string,
  map: (row: Row) => T,
  set: Dispatch<SetStateAction<T[]>>,
  upsert: (set: Dispatch<SetStateAction<T[]>>, item: T) => void = upsertById,
): RealtimeChannel {
  return channel
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table, filter: spaceFilter }, (p) =>
      upsert(set, map(p.new as Row)),
    )
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table, filter: spaceFilter }, (p) =>
      upsert(set, map(p.new as Row)),
    )
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table }, (p) =>
      removeById(set, (p.old as { id: string }).id),
    )
}

/** Do two snapshots hold the very same collections? Stores replace a list on
 *  every change, so comparing one level by identity is enough. */
export function sameSnapshot(a: object, b: object): boolean {
  const left = Object.values(a)
  const right = Object.values(b)
  return left.length === right.length && left.every((value, i) => value === right[i])
}

/** The last data each feature showed, by channel prefix + space, so coming
 *  back to a feature paints at once instead of behind a loading screen.
 *  AuthedApp owns the map, so it's dropped on sign-out and never crosses
 *  accounts. In memory only; no provider = no caching. */
export const SnapshotCacheContext = createContext<Map<string, unknown> | null>(null)

/**
 * The load-and-sync lifecycle every store shares (live mode only; no-op
 * without keys or before the space resolves):
 *
 *   1. Open one realtime channel, wired up by the caller, and subscribe.
 *   2. Fetch the snapshot when the channel reports SUBSCRIBED. Reading only
 *      after the join is what makes the handoff race-free: anything written
 *      before the read is in the snapshot, anything after it arrives as an
 *      event. Doing it in this order means ONE fetch, not the two (mount +
 *      join) an eager initial load would cost.
 *   3. Every later SUBSCRIBED is a rejoin after a drop (laptop sleep,
 *      network blip), so it refetches to cover the gap. applySnapshot is
 *      idempotent, so overlapping loads are harmless — an `inFlight` guard
 *      collapses them anyway.
 *
 * Realtime is a nice-to-have, never a gate on seeing your data: if the
 * channel errors or times out before the first load, we fetch regardless,
 * and a 1.5s timer fetches anyway if no status has arrived at all (a slow
 * or hung websocket must not hold the page blank). `loading` flips false
 * once that first load settles, successfully or not.
 *
 * Coming back to a feature: the store's state died with its page, but its
 * last data is kept in SnapshotCacheContext. That is applied before the first
 * paint with `loading` already false, and the steps above still run, so the
 * kept data is only ever a stand-in until the refetch lands. The returned
 * `refreshing` is true until then: a page must check it before treating a
 * missing row as gone (the row may be newer than the kept data — e.g. the
 * Groceries list the meal plan just created). Since the page is usable while
 * that refetch runs, a fetch the user (or a realtime event) edited past is
 * thrown away and run again rather than applied over the edit.
 *
 * `fetchAll`, `applySnapshot`, and `wire` must be referentially stable
 * (useCallback) — they're effect dependencies.
 */
export function useSpaceSync<Snapshot extends object>({
  spaceId,
  channelPrefix,
  current,
  fetchAll,
  applySnapshot,
  setLoading,
  setError,
  wire,
}: {
  spaceId: string | null
  /** Unique per store — both stores can be mounted in one session and their
   *  channel names must not collide. */
  channelPrefix: string
  /** The store's data right now, in snapshot shape — what gets kept when the
   *  page unmounts, local edits and realtime changes included. */
  current: Snapshot
  /** Fetch one full snapshot; throws on the first failed query. */
  fetchAll: () => Promise<Snapshot | null>
  applySnapshot: (snap: Snapshot) => void
  setLoading: (loading: boolean) => void
  setError: (error: string | null) => void
  /** Attach the store's postgres_changes handlers (see syncTable) and return
   *  the channel. */
  wire: (channel: RealtimeChannel, spaceFilter: string) => RealtimeChannel
}): { refreshing: boolean } {
  const cache = useContext(SnapshotCacheContext)
  const [refreshing, setRefreshing] = useState(Boolean(supabase))
  const latest = useRef(current)
  /** Counts changes to the store's data other than snapshots applied here. */
  const edits = useRef(0)
  useLayoutEffect(() => {
    if (!sameSnapshot(latest.current, current)) edits.current += 1
    latest.current = current
  })

  // One effect: subscribe, then load off the join. Realtime also streams the
  // partner's changes into local state so their edits appear without a
  // reload — that requires the tables to be in the `supabase_realtime`
  // publication (see schema.sql). DB cascades arrive as their own events, so
  // wires need no special-casing for them. A LAYOUT effect so kept data is in
  // place before the browser paints the loading screen.
  useLayoutEffect(() => {
    if (!supabase || !spaceId) return
    const client = supabase
    let cancelled = false
    /** Collapses overlapping loads (e.g. the fallback timer racing a join). */
    let inFlight = false
    /** A load requested while one was already running — re-run once, so a
     *  join that lands mid-fetch still gets a read that provably follows it. */
    let queued = false
    /** The first load is the one `loading` is about; later ones are refreshes. */
    let loadedOnce = false
    /** A fetch has landed, so what the store holds is worth keeping. */
    let fetched = false

    const cacheKey = `${channelPrefix}:${spaceId}`
    const kept = cache?.get(cacheKey) as Snapshot | undefined
    const apply = (snap: Snapshot) => {
      applySnapshot(snap)
      latest.current = snap
    }
    if (kept) apply(kept)
    setLoading(!kept)
    setRefreshing(true)
    setError(null)

    const load = () => {
      if (cancelled) return
      if (inFlight) {
        queued = true
        return
      }
      inFlight = true
      let outdated = false
      const editsBefore = edits.current
      fetchAll()
        .then((snap) => {
          if (cancelled || !snap) return
          // Edited while this was in the air, so it may predate the edit.
          // (A first load has nothing on screen to protect: always apply.)
          outdated = edits.current !== editsBefore && (loadedOnce || kept !== undefined)
          if (outdated) {
            queued = true
            return
          }
          apply(snap)
          fetched = true
        })
        .catch((err) => {
          if (!cancelled) setError(errorMessage(err))
        })
        .finally(() => {
          inFlight = false
          if (cancelled) return
          // Whether or not it worked, the page stops waiting on it.
          if (!loadedOnce && !outdated) {
            loadedOnce = true
            setLoading(false)
            setRefreshing(false)
          }
          if (queued) {
            queued = false
            load()
          }
        })
    }

    const channel = wire(client.channel(cacheKey), `space_id=eq.${spaceId}`)

    channel.subscribe((status) => {
      if (cancelled) return
      if (status === 'SUBSCRIBED') {
        // Every join loads: the first one is the initial snapshot (read after
        // the join, so nothing can slip between the two), later ones cover
        // whatever was missed while the socket was down.
        load()
      } else if (!loadedOnce && (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT')) {
        // Realtime unavailable — show the data anyway rather than a blank page.
        load()
      }
    })

    // Backstop: a websocket that neither joins nor reports an error would
    // otherwise hold the first paint forever.
    const fallback = setTimeout(() => {
      if (!loadedOnce) load()
    }, 1500)

    return () => {
      cancelled = true
      clearTimeout(fallback)
      client.removeChannel(channel)
      if (fetched) cache?.set(cacheKey, latest.current)
    }
  }, [spaceId, channelPrefix, cache, fetchAll, applySnapshot, setLoading, setError, wire])

  return { refreshing }
}
