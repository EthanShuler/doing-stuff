import { useMemo, useState } from 'react'
import { Box, Button, Group, SegmentedControl, Text, TextInput, UnstyledButton } from '@mantine/core'
import { useLocation, useNavigate, useParams } from 'react-router'
import type { Recipe } from '../../types'
import { colors, fonts, text } from '../../theme'
import { useBusy } from '../../lib/useBusy'
import { usePhotoSession } from '../../lib/photoSession'
import { keysIn, useTriFilter } from '../../lib/triFilter'
import { TagFilterPills } from '../../components/TagFilterPills'
import { useConfirm } from '../../components/ConfirmModal'
import { ControlBar } from '../../components/ControlBar'
import { EmptyCard } from '../../components/EmptyCard'
import { FloatingBanner } from '../../components/FloatingBanner'
import { PageFrame } from '../../components/PageFrame'
import { PullButton } from '../../components/PullModal'
import { Splash } from '../../components/Splash'
import { useRecipeStore } from './useRecipeStore'
import type { RecipeDraft } from './useRecipeStore'
import { distinctRecipeTags, filterRecipes, shelveRecipes, sortRecipes } from './derive'
import { RecipeGrid } from './RecipeGrid'
import { RecipeList } from './RecipeList'
import { RecipeDetail } from './RecipeDetail'
import { RecipeModal } from './RecipeModal'
import { RecipePullModal } from './RecipePullBody'
import { removeRecipePhoto } from './photos'
import { useMealPlanStore } from '../meal-plan/useMealPlanStore'
import { MealPlanScreen } from '../meal-plan/MealPlanScreen'

type View = 'grid' | 'list'

const emptyDraft = (): RecipeDraft => ({
  title: '',
  imageUrl: '',
  ingredients: '',
  steps: '',
  source: '',
  sourceUrl: '',
  tags: [],
  servings: '',
  totalTime: '',
  notes: '',
  groceryList: '',
  stapleItems: [],
})

/** A shelf's heading on the index ("📌 Pinned", "All"). The grid
 *  and list below bring their own top margin, so this pulls them in. */
function ShelfHeading({ children }: { children: string }) {
  return (
    <Text component="h2" fz={20} c={colors.ink} mt={26} mb={-12} style={{ fontFamily: fonts.serif, fontWeight: 400 }}>
      {children}
    </Text>
  )
}

/** The shared cookbook. /recipes (the index: grid/list toggle, search, tag
 *  pills), /recipes/plan (the meal plan) and /recipes/:id (the full recipe
 *  page you cook from) all render this same component — the doing-stuff
 *  multi-route trick — so the stores and their realtime channels survive
 *  opening and closing recipes and switching screens. */
export function RecipesPage({ spaceId, configured }: { spaceId: string | null; configured: boolean }) {
  const store = useRecipeStore(spaceId)
  const navigate = useNavigate()
  const confirm = useConfirm()
  const { id: openId } = useParams()
  const planning = useLocation().pathname === '/recipes/plan'
  const mealPlan = useMealPlanStore(spaceId)

  // Cookbook / Meal plan — routes, so each screen deep-links.
  const screenToggle = (
    <SegmentedControl
      value={planning ? 'plan' : 'cookbook'}
      onChange={(value) => navigate(value === 'plan' ? '/recipes/plan' : '/recipes')}
      data={[
        { label: 'Cookbook', value: 'cookbook' },
        { label: 'Meal plan', value: 'plan' },
      ]}
    />
  )

  const [view, setView] = useState<View>('grid')
  const [search, setSearch] = useState('')

  // Tri-state tag pills, shared with the tier boards (src/lib/triFilter).
  const tagFilter = useTriFilter()
  const { active: filterActive, clear: clearTagFilter } = tagFilter
  const includedTags = keysIn(tagFilter.state, 'include')
  const excludedTags = keysIn(tagFilter.state, 'exclude')
  const allTags = useMemo(() => distinctRecipeTags(store.recipes), [store.recipes])

  const shown = useMemo(
    () => sortRecipes(filterRecipes(store.recipes, search, includedTags, excludedTags)),
    [store.recipes, search, tagFilter.state],
  )
  // Pinned first, then All, then the Shelved drawer (stored as shelf
  // 'hidden') — closed until opened, except while a search or tag filter is
  // on (a match in the drawer has to be visible).
  const shelves = shelveRecipes(shown)
  const filtering = filterActive || search.trim().length > 0
  const [hiddenOpen, setHiddenOpen] = useState(false)
  const showHidden = hiddenOpen || filtering

  const [modalOpen, setModalOpen] = useState(false)
  // "Pull from…": a fresh modal (new key) per opening, so it starts clean.
  const [pullOpen, setPullOpen] = useState(false)
  const [pullSession, setPullSession] = useState(0)
  const openPull = () => {
    setPullSession((n) => n + 1)
    setPullOpen(true)
  }
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState<RecipeDraft>(emptyDraft)

  // The modal's uploads, so abandoned picks get deleted (src/lib/photoSession).
  const photos = usePhotoSession(store.uploadPhoto, removeRecipePhoto)

  const openAdd = () => {
    photos.begin('')
    setEditingId(null)
    setDraft(emptyDraft())
    setModalOpen(true)
  }

  const openEdit = (recipe: Recipe) => {
    photos.begin(recipe.imageUrl)
    setEditingId(recipe.id)
    setDraft({
      title: recipe.title,
      imageUrl: recipe.imageUrl,
      ingredients: recipe.ingredients,
      steps: recipe.steps,
      source: recipe.source,
      sourceUrl: recipe.sourceUrl,
      tags: recipe.tags,
      servings: recipe.servings,
      totalTime: recipe.totalTime,
      notes: recipe.notes,
      groceryList: recipe.groceryList,
      stapleItems: recipe.stapleItems,
    })
    setModalOpen(true)
  }

  const closeModal = () => {
    photos.discard()
    setModalOpen(false)
    setEditingId(null)
  }

  const { busy: saving, run: runSave } = useBusy()
  const { busy: deleting, run: runDelete } = useBusy()
  const saveRecipe = () =>
    runSave(async () => {
      if (!draft.title.trim() || deleting) return
      try {
        if (editingId) await store.updateRecipe(editingId, draft)
        else await store.addRecipe(draft)
        photos.commit(draft.imageUrl.trim())
        closeModal()
      } catch {
        // Write failed — keep the modal open; store.error shows the reason.
      }
    })

  const deleteEditingRecipe = () =>
    runDelete(async () => {
      if (saving) return
      if (!editingId) {
        closeModal()
        return
      }
      if (!(await confirm({ title: 'Delete this recipe for everyone?', message: 'Its photo is removed too.' }))) return
      try {
        await store.deleteRecipe(editingId)
        closeModal()
        // If its page was open, it no longer exists — back to the index.
        if (openId === editingId) navigate('/recipes')
      } catch {
        // Keep the modal open on failure.
      }
    })

  // Cancel / Escape / click-out are ignored while a write is in flight: its
  // late closeModal() would otherwise shut whatever modal is open by then,
  // and the discard would race the save's own photo cleanup.
  const requestClose = () => {
    if (!saving && !deleting) closeModal()
  }

  // Both branches gate: a deep link to /recipes/:id would otherwise flash
  // "Recipe not found" for as long as the first load takes.
  const openRecipe = openId ? store.recipes.find((r) => r.id === openId) ?? null : null
  const maybeMissing = Boolean(openId) && !openRecipe
  const loadingData =
    configured && (store.loading || (maybeMissing && store.refreshing) || (planning && mealPlan.loading))

  const shelf = (recipes: Recipe[]) =>
    view === 'list' ? (
      <RecipeList recipes={recipes} onOpen={(recipe) => navigate(`/recipes/${recipe.id}`)} />
    ) : (
      <RecipeGrid recipes={recipes} onOpen={(recipe) => navigate(`/recipes/${recipe.id}`)} />
    )

  return (
    <>
      <title>
        {openRecipe
          ? `${openRecipe.title} · cajubinile.com`
          : planning
            ? 'Meal plan · cajubinile.com'
            : 'Recipes · cajubinile.com'}
      </title>
      <FloatingBanner message={store.error} tone="error" onDismiss={store.clearError} />
      <FloatingBanner
        message={mealPlan.error}
        tone="error"
        top={store.error ? 116 : 68}
        onDismiss={mealPlan.clearError}
      />
      <FloatingBanner
        message={store.notice}
        tone="notice"
        top={68 + 48 * [store.error, mealPlan.error].filter(Boolean).length}
        onDismiss={store.clearNotice}
      />

      <PageFrame>
        {loadingData ? (
          <Splash text="Loading your space…" mih="40vh" />
        ) : planning ? (
          <MealPlanScreen store={mealPlan} recipes={sortRecipes(store.recipes)} screenToggle={screenToggle} />
        ) : openId ? (
          openRecipe ? (
            <RecipeDetail
              recipe={openRecipe}
              profiles={store.profiles}
              onBack={() => navigate('/recipes')}
              onEdit={() => openEdit(openRecipe)}
              onMark={(list, index, marked) => void store.setMark(openRecipe.id, list, index, marked)}
              onClearMarks={() => void store.clearMarks(openRecipe.id)}
              onShelf={(value) => void store.setShelf(openRecipe.id, value)}
            />
          ) : (
            <EmptyCard title="Recipe not found" blurb="It may have been deleted.">
              <Button variant="secondary" onClick={() => navigate('/recipes')}>
                ← All recipes
              </Button>
            </EmptyCard>
          )
        ) : (
          <>
            <ControlBar
              left={
                <>
                  {screenToggle}
                  <SegmentedControl
                    value={view}
                    onChange={(value) => setView(value as View)}
                    data={[
                      { label: 'Grid', value: 'grid' },
                      { label: 'List', value: 'list' },
                    ]}
                  />
                  <TextInput
                    value={search}
                    onChange={(event) => setSearch(event.currentTarget.value)}
                    placeholder="Search recipes…"
                    aria-label="Search recipes by title"
                    rightSection={
                      search ? (
                        <UnstyledButton
                          onClick={() => setSearch('')}
                          aria-label="Clear search"
                          style={{ color: colors.faint, fontSize: 14, lineHeight: 1 }}
                        >
                          ✕
                        </UnstyledButton>
                      ) : null
                    }
                    w={200}
                  />
                </>
              }
              right={
                <Group gap={6} wrap="nowrap">
                  <PullButton featureKey="recipes" onClick={openPull} />
                  <Button onClick={openAdd}>+ Add recipe</Button>
                </Group>
              }
            />

            <TagFilterPills
              tags={allTags}
              allLabel="All recipes"
              state={tagFilter.state}
              onCycle={tagFilter.cycle}
              onCycleBack={tagFilter.cycleBack}
              onClear={clearTagFilter}
            />

            {shown.length === 0 ? (
              filtering ? (
                <EmptyCard title="Nothing matches" blurb="No recipe fits that search and those tags." />
              ) : (
                <EmptyCard
                  title="No recipes yet"
                  blurb="Only a title is required."
                />
              )
            ) : (
              <>
                {shelves.pinned.length > 0 && (
                  <>
                    <ShelfHeading>📌 Pinned</ShelfHeading>
                    {shelf(shelves.pinned)}
                  </>
                )}
                {shelves.main.length > 0 && (
                  <>
                    {shelves.pinned.length > 0 && <ShelfHeading>All</ShelfHeading>}
                    {shelf(shelves.main)}
                  </>
                )}
                {shelves.hidden.length > 0 && (
                  <Box mt={28} style={{ borderTop: `1px dotted ${colors.dotted}` }}>
                    <UnstyledButton
                      onClick={() => setHiddenOpen((open) => !open)}
                      aria-expanded={showHidden}
                      // A filter holds the drawer open, so the toggle would do nothing.
                      disabled={filtering}
                      py={10}
                      style={{ fontFamily: fonts.sans, fontSize: text.small, fontWeight: 600, color: colors.muted }}
                    >
                      {showHidden ? '▾' : '▸'} Shelved · {shelves.hidden.length}
                    </UnstyledButton>
                    {showHidden && <Box mt={-14}>{shelf(shelves.hidden)}</Box>}
                  </Box>
                )}
              </>
            )}
          </>
        )}
      </PageFrame>

      <RecipeModal
        opened={modalOpen}
        draft={draft}
        isEditing={editingId !== null}
        tagSuggestions={allTags}
        onChange={(patch) => setDraft((prev) => ({ ...prev, ...patch }))}
        onUpload={photos.upload}
        saving={saving}
        onSave={() => void saveRecipe()}
        onDelete={() => void deleteEditingRecipe()}
        onClose={requestClose}
      />

      <RecipePullModal key={pullSession} opened={pullOpen} onClose={() => setPullOpen(false)} store={store} />
    </>
  )
}
