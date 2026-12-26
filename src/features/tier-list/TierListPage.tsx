import { useEffect, useMemo, useState } from 'react'
import { Link, Navigate, useNavigate, useParams } from 'react-router'
import { Button, SegmentedControl, Select, Text } from '@mantine/core'
import type { ListKey, Tier, TierItem, TierKind } from '../../types'
import { colors, fonts, text } from '../../theme'
import { today } from '../../lib/format'
import { parseReleaseYear } from '../../lib/releaseYear'
import { useBusy } from '../../lib/useBusy'
import { useFeatureEnabled } from '../../data/useSpace'
import { keysIn, pickKeys, useTriFilter } from '../../lib/triFilter'
import { TagFilterPills } from '../../components/TagFilterPills'
import { useConfirm } from '../../components/ConfirmModal'
import { ControlBar } from '../../components/ControlBar'
import { FloatingBanner } from '../../components/FloatingBanner'
import { PageFrame } from '../../components/PageFrame'
import { PullButton } from '../../components/PullModal'
import { Splash } from '../../components/Splash'
import { useTierListStore } from './useTierListStore'
import { boardViewers, datesArePersonal, deriveBoard, distinctTags, findContainer, findSameTitle, distinctUserTags, filterByTags, filterByUserTags, isSharedBoard, listIdOf, listKeyFor, placementOwner, tracksReleaseYear, userTagMap } from './derive'
import type { ShelfId } from './derive'
import { copyFor } from './copy'
import { TierBoard } from './TierBoard'
import { BoardView, SHELVES_COLLAPSED } from './BoardView'
import type { ShelfOpenState } from './BoardView'
import { CardVisual } from './TierCard'
import { ItemModal } from './ItemModal'
import type { ItemDraft } from './ItemModal'
import { ListPicker } from './ListPicker'
import { TierPullModal } from './TierPullBody'
import { ListModal, draftFromList, emptyListDraft } from './ListModal'
import type { ListDraft } from './ListModal'

// An add is "just finished this" → default the date to today (the shared
// watched date, or your own read date for books). A dateless board (a custom
// list) drops it on save.
const emptyDraft = (): ItemDraft => ({
  title: '',
  imageUrl: '',
  doneOn: today(),
  tags: [],
  myTags: [],
  creator: '',
  releaseYear: '',
})

/** The built-in kinds whose want-to list lives in the Lists feature: what that
 *  list is called there, and its route. Games and custom boards have none. */
const LIST_LINK: Partial<Record<TierKind, { label: string; path: string }>> = {
  movie: { label: 'Watchlist', path: '/lists/movies' },
  tv: { label: 'Watchlist', path: '/lists/tv' },
  book: { label: 'Reading list', path: '/lists/books' },
}

interface TierListPageProps {
  /** The built-in board this route renders. Omitted for `/tiers/:id`, where
   *  the list id in the URL names the board instead. */
  kind?: TierKind
  spaceId: string | null
  userId: string | null
  configured: boolean
}

/** Up to this many boards the picker is a SegmentedControl; beyond, a Select. */
const MAX_SEGMENTED_VIEWERS = 3

/** Every tier-list route — the four built-ins and `/tiers/:id` — renders this
 *  same component in the same tree slot, so the store (and its realtime
 *  channel) survives switching boards; only the key changes and the board
 *  re-derives. */
export function TierListPage({ kind, spaceId, userId, configured }: TierListPageProps) {
  const store = useTierListStore(spaceId, userId)
  const confirm = useConfirm()
  const navigate = useNavigate()
  const { id: routeListId } = useParams()
  // Which board is showing: a built-in kind from the route, or the custom
  // list named in the URL.
  const key: ListKey = kind ?? listKeyFor(routeListId ?? '')
  const copy = copyFor(key, store.lists)
  const noun = copy.noun
  // The board's date words, or null where it tracks no date (a custom list) —
  // then there's no date field and no second shelf, just Unranked.
  const dates = copy.dates
  // Books track "have I read it" per person; everything else shares one date.
  const personal = datesArePersonal(key)
  // A shared custom list has ONE board every member drags on (null-owner
  // placements) — no board picker, nothing read-only.
  const shared = isSharedBoard(key, store.lists)
  // The want-to list link points into the Lists feature — only when this
  // space uses it.
  const listsEnabled = useFeatureEnabled('lists')

  // Whose board is showing: "You" first, then this space's other members in
  // join order. Yours is drag-and-drop; anyone else's renders the same layout
  // read-only (their placements are also read-only under RLS). A pick whose
  // member has left falls back to your own board.
  const viewers = boardViewers(store.memberIds, store.profiles, store.selfId)
  const [pickedViewerId, setPickedViewerId] = useState<string | null>(null)
  const viewer = viewers.find((v) => v.id === pickedViewerId) ?? viewers[0] ?? null
  const showingOther = !shared && viewer !== null && viewer.id !== store.selfId

  // The shelves under the tiers start collapsed (a long unranked shelf
  // otherwise pushes the tiers off screen). Owned here rather than in
  // BoardView so expanding one survives the board-picker and filter switches
  // — which swap board components — and resets on a board switch.
  const [openShelves, setOpenShelves] = useState<ShelfOpenState>(SHELVES_COLLAPSED)
  const toggleShelf = (shelf: ShelfId) => setOpenShelves((prev) => ({ ...prev, [shelf]: !prev[shelf] }))

  const [modalOpen, setModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState<ItemDraft>(emptyDraft)

  // The list modal (create / re-word a space-defined list) is separate: it
  // edits the BOARD, not an item on it.
  const [listModalOpen, setListModalOpen] = useState(false)
  // "Pull from…" another space (mounted only while open — each open starts fresh).
  const [pullOpen, setPullOpen] = useState(false)
  // What the last pull brought is a passing note: it clears itself.
  const { notice, clearNotice } = store
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(clearNotice, 6000)
    return () => clearTimeout(timer)
  }, [notice, clearNotice])
  const [listDraft, setListDraft] = useState<ListDraft>(emptyListDraft)
  const [editingList, setEditingList] = useState(false)

  // Tag filters — two tri-state pill rows (see src/lib/triFilter): the
  // item's SHARED tags, and YOUR OWN tags ("Mine" filters by yours even on
  // someone else's board). The rows AND together. While either is set the
  // board shows only matching items — read-only, because drops between
  // visible neighbors would land at arbitrary positions relative to the
  // hidden cards. Each row's state is pruned to tags still in use, so a
  // retagged item can't strand a stale filter with its pill gone.
  const tagFilter = useTriFilter()
  const myTagFilter = useTriFilter()
  const { clear: clearTagFilter } = tagFilter
  const { clear: clearMyTagFilter } = myTagFilter
  const kindTags = distinctTags(store.items, key)
  const myKindTags = distinctUserTags(store.items, store.userTags, store.selfId, key)
  const sharedTagState = pickKeys(tagFilter.state, kindTags)
  const myTagState = pickKeys(myTagFilter.state, myKindTags)
  const filterActive = Object.keys(sharedTagState).length > 0 || Object.keys(myTagState).length > 0
  useEffect(() => {
    clearTagFilter()
    clearMyTagFilter()
  }, [key])
  // Every board renders this same component, so a board switch (a picker pill,
  // or browser back/forward) must drop an open modal: saving a movie draft
  // onto /tv would file it under the wrong board, and a book edit saved on a
  // movie route would flip its date semantics.
  useEffect(() => {
    setModalOpen(false)
    setEditingId(null)
    setListModalOpen(false)
    setOpenShelves(SHELVES_COLLAPSED)
  }, [key])
  const viewerId = showingOther ? viewer.id : store.selfId
  const visibleItems = filterByUserTags(
    filterByTags(store.items, keysIn(sharedTagState, 'include'), keysIn(sharedTagState, 'exclude')),
    store.userTags,
    store.selfId,
    keysIn(myTagState, 'include'),
    keysIn(myTagState, 'exclude'),
  )
  const board = deriveBoard(visibleItems, store.placements, store.completions, viewerId, key, shared)

  // Placement position per item on the board you drag — yours, or the shared
  // one — for the neighbor lookup when a drop lands.
  const owner = placementOwner(shared, store.selfId)
  const positions = useMemo(
    () => new Map(store.placements.filter((p) => p.userId === owner).map((p) => [p.itemId, p.position])),
    [store.placements, owner],
  )

  const openAdd = () => {
    setEditingId(null)
    setDraft(emptyDraft())
    setModalOpen(true)
  }

  const openEdit = (item: TierItem) => {
    setEditingId(item.id)
    // The date field edits the shared watched date — or, for books, YOUR own
    // read date (blank = you haven't read it, whatever anyone else has done).
    const dateOn = personal
      ? store.completions.find((r) => r.itemId === item.id && r.userId === store.selfId)?.doneOn ?? ''
      : item.doneOn ?? ''
    setDraft({
      title: item.title,
      imageUrl: item.imageUrl,
      doneOn: dateOn,
      tags: item.tags,
      myTags: userTagMap(store.userTags, store.selfId).get(item.id) ?? [],
      creator: item.creator,
      releaseYear: item.releaseYear ? String(item.releaseYear) : '',
    })
    setModalOpen(true)
  }

  // Same title already on this board? The modal flags it (and offers to open
  // that one) but still saves — a flag, not a block. "Where" reads off YOUR
  // own unfiltered board (or the shared one), whoever's board is showing.
  const sameTitle = modalOpen
    ? findSameTitle(store.items, key, draft.title, tracksReleaseYear(key) ? parseReleaseYear(draft.releaseYear) ?? null : null, editingId)
    : null
  const duplicate = sameTitle
    ? (() => {
        const spot = findContainer(deriveBoard(store.items, store.placements, store.completions, store.selfId, key, shared), sameTitle.id)
        const where =
          spot === 'unranked'
            ? 'on the Unranked shelf'
            : spot === 'unwatched'
              ? `on the ${dates?.shelfLabel ?? 'Unranked'} shelf`
              : spot
                ? `ranked ${spot}`
                : 'on this board'
        return { item: sameTitle, where }
      })()
    : null

  const closeModal = () => {
    setModalOpen(false)
    setEditingId(null)
  }

  const { busy: saving, run: runSave } = useBusy()
  const saveItem = () =>
    runSave(async () => {
      if (!draft.title.trim()) return
      try {
        // A custom list tracks no date — never write one, even though the
        // draft carries today's by default.
        const dateOn = dates ? draft.doneOn || null : null
        // Same for the year; the modal blocks saving an unparseable one.
        const year = tracksReleaseYear(key) ? parseReleaseYear(draft.releaseYear) ?? null : null
        if (editingId) await store.updateItem(editingId, key, draft.title, draft.imageUrl, draft.creator, year, dateOn, draft.tags, draft.myTags)
        else await store.addItem(key, draft.title, draft.imageUrl, draft.creator, year, dateOn, draft.tags, draft.myTags)
        closeModal()
      } catch {
        // Write failed — keep the modal open; store.error shows the reason.
      }
    })

  const deleteEditingItem = async () => {
    if (!editingId) {
      closeModal()
      return
    }
    try {
      const ok = await confirm({
        title: `Delete this ${noun} for everyone?`,
        message: "Everyone's rankings of it are removed too.",
      })
      if (!ok) return
      await store.deleteItem(editingId)
      closeModal()
    } catch {
      // Keep the modal open on failure.
    }
  }

  // --- The list itself (the board's own name and words) ---

  const activeList = store.lists.find((l) => l.id === listIdOf(key)) ?? null

  const openNewList = () => {
    setEditingList(false)
    setListDraft(emptyListDraft())
    setListModalOpen(true)
  }

  const openEditList = () => {
    if (!activeList) return
    setEditingList(true)
    setListDraft(draftFromList(activeList))
    setListModalOpen(true)
  }

  const { busy: savingList, run: runSaveList } = useBusy()
  const saveList = () =>
    runSaveList(async () => {
      if (!listDraft.name.trim() || !listDraft.noun.trim()) return
      try {
        if (editingList && activeList) {
          await store.updateList(activeList.id, listDraft)
          setListModalOpen(false)
        } else {
          const created = await store.addList(listDraft)
          setListModalOpen(false)
          // Land on the new board right away — it's empty and waiting.
          navigate(`/tiers/${created.id}`)
        }
      } catch {
        // Write failed — keep the modal open; store.error shows the reason.
      }
    })

  const deleteActiveList = async () => {
    if (!activeList) return
    const ok = await confirm({
      title: `Delete the "${activeList.name}" list for everyone?`,
      message: `Every ${activeList.noun} on it and everyone's rankings of them are removed too.`,
    })
    if (!ok) return
    try {
      await store.deleteList(activeList.id)
      setListModalOpen(false)
      // The <Navigate> guard below bounces this route to /movies once the
      // list row is gone.
    } catch {
      // Keep the modal open on failure.
    }
  }

  // Gate on the first data load (live mode only; the space resolves in App).
  // The picker and control bar stay put; only the board waits.
  // A list that isn't in the kept data may just be newer than it, so that waits
  // for the refetch too.
  const missingList = listIdOf(key) !== null && activeList === null
  const loadingData = configured && (store.loading || (missingList && store.refreshing))

  // A `list:<id>` key with no matching row means the list never existed, or
  // someone else just deleted the one you were looking at. Checked AFTER the
  // loading gate so a hard load of /tiers/:id in live mode waits for the
  // snapshot instead of bouncing on an empty store; in seed mode the data is
  // there from the first render, so it bounces immediately.
  if (missingList && !loadingData) {
    return <Navigate to="/movies" replace />
  }

  return (
    <>
      <title>{`${copy.pageTitle} · cajubinile.com`}</title>
      <FloatingBanner message={store.error} tone="error" onDismiss={store.clearError} />
      <FloatingBanner
        message={store.notice}
        tone="notice"
        top={store.error ? 116 : 68}
        onDismiss={store.clearNotice}
      />

      <PageFrame>
        {/* Which list you're looking at — the four boards used to be four
            header nav items. */}
        <ListPicker
          lists={store.lists}
          activeKey={key}
          onNew={openNewList}
          onEdit={openEditList}
        />

        <ControlBar
          left={
            <>
              {!loadingData &&
                (shared ? (
                  <Text fz={text.small} c={colors.muted} visibleFrom="sm" style={{ fontFamily: fonts.sans }}>
                    Shared board — everyone ranks together.
                  </Text>
                ) : viewer && viewers.length > MAX_SEGMENTED_VIEWERS ? (
                  <Select
                    aria-label="Whose board"
                    value={viewer.id}
                    onChange={(value) => value && setPickedViewerId(value)}
                    data={viewers.map((v) => ({ label: v.label, value: v.id }))}
                    allowDeselect={false}
                    w={180}
                  />
                ) : viewer && viewers.length > 1 ? (
                  <SegmentedControl
                    value={viewer.id}
                    onChange={setPickedViewerId}
                    data={viewers.map((v) => ({ label: v.label, value: v.id }))}
                  />
                ) : (
                  // Third row at phone width — the board itself says as much.
                  <Text fz={text.small} c={colors.muted} visibleFrom="sm" style={{ fontFamily: fonts.sans }}>
                    You’re the only one in this space.
                  </Text>
                ))}
              {/* The want-to list moved out to its own feature; point at it
                  from the board it feeds, when this space uses Lists. Custom
                  boards have none. */}
              {listsEnabled && kind && LIST_LINK[kind] && (
                <Text
                  component={Link}
                  to={LIST_LINK[kind].path}
                  fz={text.small}
                  c={colors.muted}
                  style={{ fontFamily: fonts.sans, textDecoration: 'none' }}
                >
                  {LIST_LINK[kind].label} →
                </Text>
              )}
            </>
          }
          right={
            <>
              {/* Renders nothing unless another space shows Tier Lists. */}
              {!loadingData && <PullButton featureKey="tier-lists" onClick={() => setPullOpen(true)} />}
              <Button onClick={openAdd}>+ Add {noun}</Button>
            </>
          }
        />

        {loadingData ? (
          <Splash text="Loading your space…" mih="40vh" />
        ) : (
          <>
            {/* Tag filter pills — each row only once something on this kind
                carries that kind of tag. "Mine" is always YOUR tags. */}
            <TagFilterPills
              label="Shared"
              tags={kindTags}
              allLabel={`All ${noun}s`}
              state={sharedTagState}
              onCycle={tagFilter.cycle}
              onCycleBack={tagFilter.cycleBack}
              onClear={clearTagFilter}
            />
            <TagFilterPills
              label="Mine"
              tags={myKindTags}
              allLabel={`All ${noun}s`}
              state={myTagState}
              onCycle={myTagFilter.cycle}
              onCycleBack={myTagFilter.cycleBack}
              onClear={clearMyTagFilter}
            />

            {showingOther ? (
              <>
                <BoardView
                  board={board}
                  renderCard={(item) => <CardVisual key={item.id} item={item} emoji={copy.emoji} />}
                  shelfHint={`${viewer.label} hasn't ranked everything yet.`}
                  unwatchedHint={dates ? `Nothing waiting to be ${dates.past}.` : undefined}
                  unwatchedLabel={dates?.shelfLabel ?? null}
                  openShelves={openShelves}
                  onToggleShelf={toggleShelf}
                />
              </>
            ) : filterActive ? (
              // Your board, filtered: hidden cards make drop positions ambiguous,
              // so this is the same read-only layout — cards still open the editor.
              <>
                <Text fz={text.small} c={colors.faint} mt={16} style={{ fontFamily: fonts.sans, fontStyle: 'italic' }}>
                  Filtered by tag — clear the filter to rearrange.
                </Text>
                <BoardView
                  board={board}
                  renderCard={(item) => (
                    <CardVisual key={item.id} item={item} emoji={copy.emoji} onClick={() => openEdit(item)} />
                  )}
                  shelfHint={`No unranked ${noun}s match this filter.`}
                  unwatchedHint={
                    dates ? `No ${dates.shelfLabel.toLowerCase()} ${noun}s match this filter.` : undefined
                  }
                  unwatchedLabel={dates?.shelfLabel ?? null}
                  openShelves={openShelves}
                  onToggleShelf={toggleShelf}
                />
              </>
            ) : (
              <TierBoard
                board={board}
                positions={positions}
                // `shared` routes the writes at the list's one shared board
                // (null-owner rows) instead of your own.
                onPlace={(itemId: string, tier: Tier, position: number) => {
                  void store.placeItem(itemId, tier, position, shared)
                }}
                onUnrank={(itemId: string) => {
                  void store.unplaceItem(itemId, shared)
                }}
                onRenormalize={(tier: Tier, orderedIds: string[]) => {
                  void store.placeTier(tier, orderedIds, shared)
                }}
                // Dragging out of the unwatched/unread shelf means "finished it"
                // → stamp today; dragging onto it clears the date. Movies/TV
                // write the shared watched date; books write YOUR read record.
                onMarkDone={(itemId: string) => {
                  void (personal ? store.setDoneOn(itemId, today()) : store.setSharedDoneOn(itemId, today()))
                }}
                onMarkUndone={(itemId: string) => {
                  void (personal ? store.setDoneOn(itemId, null) : store.setSharedDoneOn(itemId, null))
                }}
                onCardClick={openEdit}
                cardEmoji={copy.emoji}
                shelfHint={
                  board.unranked.length === 0 &&
                  board.unwatched.length === 0 &&
                  Object.values(board.tiers).every((t) => t.length === 0)
                    ? `No ${noun}s yet — add one to get started.`
                    : 'Everything is ranked. Nice.'
                }
                unwatchedHint={
                  dates ? `Drag a ${noun} here if you haven't actually ${dates.past} it yet.` : undefined
                }
                unwatchedLabel={dates?.shelfLabel ?? null}
                openShelves={openShelves}
                onToggleShelf={toggleShelf}
              />
            )}
          </>
        )}
      </PageFrame>

      <ListModal
        opened={listModalOpen}
        draft={listDraft}
        isEditing={editingList}
        onChange={(patch) => setListDraft((prev) => ({ ...prev, ...patch }))}
        saving={savingList}
        onSave={saveList}
        onDelete={deleteActiveList}
        onClose={() => setListModalOpen(false)}
      />

      {pullOpen && <TierPullModal store={store} currentKey={key} onClose={() => setPullOpen(false)} />}

      <ItemModal
        opened={modalOpen}
        kind={key}
        copy={copy}
        draft={draft}
        isEditing={editingId !== null}
        tagSuggestions={kindTags}
        myTagSuggestions={myKindTags}
        onChange={(patch) => setDraft((prev) => ({ ...prev, ...patch }))}
        saving={saving}
        onSave={saveItem}
        onDelete={deleteEditingItem}
        onClose={closeModal}
        duplicate={duplicate}
        onOpenDuplicate={duplicate ? () => openEdit(duplicate.item) : undefined}
      />
    </>
  )
}
