import { Anchor, Box, Group, TagsInput, Text, TextInput } from '@mantine/core'
import { useDebouncedValue } from '@mantine/hooks'
import type { ListKey, TierItem } from '../../types'
import { colors, fonts, text } from '../../theme'
import { ModalFooter } from '../../components/ModalFooter'
import { ModalShell } from '../../components/ModalShell'
import { TitleSearchInput, canSearch } from '../../components/TitleSearchInput'
import type { SearchKind } from '../../components/TitleSearchInput'
import type { KindCopy } from './copy'
import { CardVisual } from './TierCard'
import { tracksReleaseYear } from './derive'
import { parseReleaseYear } from '../../lib/releaseYear'

/** The draft backing the add/edit item modal. */
export interface ItemDraft {
  title: string
  imageUrl: string
  /** ISO date it was finished; '' = not yet (the item sits on the unwatched/
   *  unread shelf until it's dated or dragged into a tier). For movies/TV this
   *  is the item's shared done date; for books it's the EDITOR's own one;
   *  dateless boards (custom lists) show no field and track no date at all. */
  doneOn: string
  /** Shared filter labels ("disney", "fantasy"). */
  tags: string[]
  /** The editor's OWN filter labels — only they ever see these. */
  myTags: string[]
  /** Who made it — author/director/etc. (label per kind in copy.ts). */
  creator: string
  /** The year it came out, as typed ('' = unknown). Parsed on save —
   *  parseReleaseYear; a custom list shows no field and saves none. */
  releaseYear: string
}

export function ItemModal({
  opened,
  kind,
  copy,
  draft,
  isEditing,
  tagSuggestions = [],
  myTagSuggestions = [],
  onChange,
  saving,
  onSave,
  onDelete,
  onClose,
  duplicate = null,
  onOpenDuplicate,
}: {
  opened: boolean
  /** The board this item belongs to. Only used to pick a search provider —
   *  a custom list matches none, so it gets hand entry (the same as ice
   *  cream). All wording comes from `copy`. */
  kind: ListKey
  /** The board's wording (KIND_COPY for a built-in, customCopy for a list). */
  copy: KindCopy
  draft: ItemDraft
  isEditing: boolean
  /** Tags already used on this kind's items, offered as autocomplete options
   *  so spellings converge instead of forking ("Disney" vs "disney"). */
  tagSuggestions?: string[]
  /** Your own tags already used on this kind — same idea, per person. */
  myTagSuggestions?: string[]
  onChange: (patch: Partial<ItemDraft>) => void
  saving: boolean
  onSave: () => void
  onDelete: () => void
  onClose: () => void
  /** An item already on this board with the same title (findSameTitle), and
   *  where it sits ("ranked S", "on the Unwatched shelf"). Flagged, not
   *  blocked. */
  duplicate?: { item: TierItem; where: string } | null
  /** Switch the modal to editing that item instead. */
  onOpenDuplicate?: () => void
}) {
  const noun = copy.noun
  const showYear = tracksReleaseYear(kind)
  const parsedYear = showYear ? parseReleaseYear(draft.releaseYear) : null
  const yearInvalid = parsedYear === undefined
  const canSave = Boolean(draft.title.trim()) && !yearInvalid

  // Title suggestions — TMDB for movies/TV (needs a key), Open Library for
  // books (keyless, so always on), IGDB for games (through the backend's
  // `igdb` Edge Function). No provider covers a space-defined list — hand
  // entry only (see TitleSearchInput).
  const searchKind: SearchKind = kind === 'movie' || kind === 'tv' || kind === 'book' || kind === 'game' ? kind : null

  const heading = isEditing ? `Edit ${noun}` : `Add a ${noun}`
  const saveLabel = isEditing ? 'Save changes' : `Add ${noun}`

  // Live preview of the card exactly as it will render on the board. The
  // image URL is debounced so typing or pasting a link fires one request when
  // you stop, not one per keystroke.
  const [previewUrl] = useDebouncedValue(draft.imageUrl.trim(), 400)
  const previewItem: TierItem = {
    id: 'preview',
    kind,
    title: draft.title.trim() || 'Title…',
    imageUrl: previewUrl,
    doneOn: null,
    tags: [],
    creator: draft.creator.trim(),
    releaseYear: parsedYear ?? null,
    copiedFrom: null,
    createdBy: null,
    createdAt: '',
  }

  return (
    <ModalShell opened={opened} onClose={onClose} title={heading}>
      <Group gap={20} align="flex-start" wrap="nowrap">
        <Box flex={1}>
          <Box mb={18}>
            <TitleSearchInput
              searchKind={searchKind}
              value={draft.title}
              onChange={(title) => onChange({ title })}
              // Only overwrite the creator when the provider knows one, so a
              // TMDB pick doesn't blank a hand-typed director.
              onPick={(result) =>
                onChange({
                  title: result.title,
                  imageUrl: result.imageUrl,
                  ...(result.creator ? { creator: result.creator } : {}),
                  // Same for the year: a pick without one keeps what's typed.
                  ...(result.releaseYear ? { releaseYear: String(result.releaseYear) } : {}),
                })
              }
              label="Title"
              // A custom list has no example title to suggest.
              placeholder={copy.example ? `e.g. ${copy.example}` : `Name of the ${noun}`}
              autoFocus
              emoji={copy.emoji}
            />
            {duplicate && (
              <Text fz={text.small} c={colors.inkSoft} mt={6} style={{ fontFamily: fonts.sans }}>
                ⚠ Already on this board — {duplicate.item.title}
                {duplicate.item.releaseYear ? ` (${duplicate.item.releaseYear})` : ''}, {duplicate.where}.
                {onOpenDuplicate && (
                  <>
                    {' '}
                    <Anchor component="button" type="button" fz="inherit" onClick={onOpenDuplicate}>
                      Open it
                    </Anchor>
                  </>
                )}
              </Text>
            )}
          </Box>
          <TextInput
            label={copy.imageLabel}
            value={draft.imageUrl}
            onChange={(e) => onChange({ imageUrl: e.currentTarget.value })}
            placeholder="Paste an image link (optional)"
            mb={18}
          />
          <Group gap={12} align="flex-start" wrap="nowrap" mb={18}>
            <TextInput
              label={copy.creatorLabel}
              value={draft.creator}
              onChange={(e) => onChange({ creator: e.currentTarget.value })}
              placeholder="Optional"
              flex={1}
            />
            {showYear && (
              <TextInput
                label="Year"
                value={draft.releaseYear}
                onChange={(e) => onChange({ releaseYear: e.currentTarget.value })}
                placeholder="e.g. 2019"
                inputMode="numeric"
                maxLength={4}
                error={yearInvalid ? 'A 4-digit year' : undefined}
                w={104}
              />
            )}
          </Group>
          {/* Dateless boards (custom lists) get no field here — an item there
              is simply ranked or unranked. */}
          {copy.dates && (
            <TextInput
              label={copy.dates.fieldLabel}
              type="date"
              value={draft.doneOn}
              onChange={(e) => onChange({ doneOn: e.currentTarget.value })}
              mb={18}
            />
          )}
          <TagsInput
            label="Shared tags"
            value={draft.tags}
            onChange={(tags) => onChange({ tags })}
            data={tagSuggestions}
            placeholder={draft.tags.length === 0 ? 'e.g. fantasy, disney (optional)' : undefined}
            mb={18}
          />
          <TagsInput
            label="My tags"
            description="Only you see these."
            value={draft.myTags}
            onChange={(myTags) => onChange({ myTags })}
            data={myTagSuggestions}
            placeholder={draft.myTags.length === 0 ? 'e.g. comfort, rewatch (optional)' : undefined}
            mb={6}
          />
          <Text fz={text.caption} c={colors.faint} style={{ fontFamily: fonts.sans }}>
            {copy.boardHint}
            {canSearch(searchKind) && ` ${copy.attribution}`}
          </Text>
        </Box>
        {/* No key: MediaImage already remembers "broken" per URL, so a new
            link retries on its own without remounting the whole card. */}
        <Box mt={4}>
          <CardVisual item={previewItem} emoji={copy.emoji} />
        </Box>
      </Group>

      <ModalFooter
        onCancel={onClose}
        onConfirm={onSave}
        confirmLabel={saveLabel}
        confirmDisabled={!canSave}
        loading={saving}
        onDelete={isEditing ? onDelete : undefined}
        deleteLabel={`Delete ${noun}`}
      />
    </ModalShell>
  )
}
