/**
 * 插件设置页（plugins.bundle.config）：状态卡 + 页内顶部四个标签「记什么 · 怎么用 · 怎么管 · 其他设置」+ 保存行。
 * 插件名、简介、版本由宿主插件页的页头画（locale/*.json 的 meta 与 package.json 的 version），这里不重复。
 * 每页两层：小节（标题和一句「什么时候发生」在卡外）和卡里的项；「记什么」「其他设置」不分小节。四页都挂着、只显示选中的一页，
 * 切标签不丢草稿和各项自己的状态。打开时停在「记什么」。
 * 改动先暂存，四页共用一个保存行，吸在可视区底部、写还有几项没保存、在哪几页；有改动的标签上带一个小圆点。
 * 点保存先弹窗列出改了哪几项和保存后的影响（不再新增哪几类、已开着的对话重新带入记忆），确认后一次提交（useSettingsDraft）。
 * 模型选择、删除对话原文记录库立即执行，不进保存行。
 * 记忆页体检结果里的「改 token 上限」经导航 store 直达「怎么管」体检小节的单次体检 token 上限（SettingsFocus）。
 * 体检开关 `governance.enabled` 只在配置文件里改，界面上不放；配置文件关掉体检时依赖它的几项置灰保留、说明换成原因，不隐藏。
 * 项的顺序：先放不设就用不了的（模型、入口），再放常调的，实验性的单项放最后。
 */
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { version } from '../../../../package.json'
import type { HostEnvironment, MemoryCommand, MemoryCommandResult, ModelChoices, ModelSelection, ModelSelectionKey } from '../../../../src/gui/contract.ts'
import { isOutcomeUnknown } from '../../../command/protocol.ts'
import { bugReportUrl, FEATURE_REQUEST_URL } from '../../../feedback.ts'
import { useGateway } from '../../../gateway.ts'
import { formatNumber, useT, type Translate } from '../../../i18n.tsx'
import type { LocaleKey } from '../../../locales.ts'
import { dreamsSetting } from '../../../dreams/report.ts'
import { ALL_SCOPE, type NavStore, type NavTarget, type SettingsFocus } from '../../../nav.ts'
import { isMac } from '../../../path.ts'
import { Button } from '../../../ui/Button.tsx'
import { Chip } from '../../../ui/Chip.tsx'
import { ExternalIcon } from '../../../ui/ExternalIcon.tsx'
import { SegmentedControl, SegmentedTabs, type SegmentedTab } from '../../../ui/Segmented.tsx'
import { SettingsCard, SettingsForm, SettingsHinted, SettingsItem, SettingsMore, SettingsSection, SettingsSideItem, SettingsSwitchItem, useSettingsHintId } from '../../../ui/Settings.tsx'
import { OVERFLOW_MODES, PROMOTE_TARGETS, parsePositiveInt } from '../../../plugin-config.ts'
import {
  ACCENTS, DREAMS_CAP_MAX, DREAMS_CAP_MIN, EVIDENCE_LEVELS,
  SEARCH_OUTPUT_DEFAULT_CHARS, SEARCH_SOURCES, SEMANTIC_FIELDS, SENSITIVITIES, SENSITIVITY_NUMBERS, STEP_RANGES, configuredRoot, customTypeChanges, presetTypeChanges, builtinTypeChanges, droppedTypes, editedFields, fieldsOf,
  focusTypesBefore, focusTypesIn, toggleFocusType, governanceEnabled, hasPassageLimit, isDialogueInUse, parseDimensions, retentionRulesOf, sceneChanges, sceneTypes,
  stepDreamsCap, stepInRange, shownDimensions,
  DREAM_SESSION_RETENTIONS, DREAM_SESSIONS_KEPT_MAX, DREAMS_TIERS, type ConfigForm, type ListFields, type MemoryCounts, type Migrations, type SettingsFields, type StepField,
} from './config.ts'
import { Dialog, InfoPopover, Stepper, Switch, TextField, aboutInfo } from '../../../ui/controls.tsx'
import { DialogueRecordsItem, useDialogueRecords } from './DialogueRecords.tsx'
import { DimensionsNotice, NO_KEY_DRAFT, SemanticItems, SemanticNotice, isKeyClearable, isKeyDraftDirty, isKeyFromEnv, isReceiverChanged, useSemanticState, type KeyDraft } from './SemanticSearch.tsx'
import { ModelPicker, type PickerValue } from './ModelPicker.tsx'
import { SceneSection, sceneLabel, typeNames } from './Scenes.tsx'
import { typeLabel } from '../../../type-label.ts'
import { StatusCard } from './StatusCard.tsx'
import { useSettingsDraft, type MigrateType } from './useSettingsDraft.ts'

/** 改了会让已开着的对话重新带入记忆的项（服务端按这几项重建快照）。 */
const USAGE_FIELDS: ReadonlyArray<keyof SettingsFields> = ['budget', 'overflow', 'evidence', 'searchSource', 'memoryQuotes']

const TABS = ['what', 'how', 'manage', 'look'] as const
type Tab = (typeof TABS)[number]
/** 每页管哪几项：标签上的小圆点、保存行里的「在哪几页」按它算；类型迁移算「记什么」。 */
const TAB_FIELDS: Record<Tab, ReadonlyArray<keyof SettingsFields>> = {
  what: ['template', 'scenes', 'removedPresets', 'customTypes', 'builtinDecayDays', 'builtinTypeOverrides'],
  how: [
    'budget', 'overflow', 'searchSource', 'searchToolOutput', 'searchOutputBudget', 'evidence', 'memoryQuotes',
    'semanticEnabled', 'semanticBaseUrl', 'semanticModel', 'semanticDimensions',
  ],
  manage: [
    'dreamsTier', 'dreamsFocusTypes', 'dreamsRetention', 'dreamsKeep', 'dreamsIntervalDays', 'dreamsWeeklyCap', 'dreamsMinChanges', 'dreamsMinMessages', 'dreamsIdleMinutes',
    'scanTokenCap', 'promoteTarget', 'sensitivity', 'historyCleanup',
  ],
  look: ['accent', 'timelineView'],
}

/** 记忆页能直达的项在哪个页签、是哪个步进项。 */
const FOCUS_TARGETS: Record<SettingsFocus, { tab: Tab; field: StepField }> = {
  checkupTokenCap: { tab: 'manage', field: 'scanTokenCap' },
}

export function SettingsPage({ form, onOpenMemoryPage, now, nav }: {
  form: ConfigForm
  /** 经导航 store 直达记忆页：状态卡给范围加视图，最近删除入口给旧目标。 */
  onOpenMemoryPage: (target: NavTarget) => void
  now?: number
  /** 记忆页经 openSettings 记下的直达项从这里取：挂上时取一次，已挂着时随通知再取。 */
  nav?: Pick<NavStore, 'subscribe' | 'takeSettingsFocus'>
}) {
  const t = useT()
  const id = useId()
  const gateway = useGateway()
  const session = gateway.useSession(undefined)
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  const counts = useMemoryCounts(session)
  const migrate: MigrateType | undefined = sessionId !== undefined
    ? async (from, m) => {
      const command: MemoryCommand = m.action === 'retype' ? { cmd: 'migrate-type', from, action: 'retype', to: m.to } : { cmd: 'migrate-type', from, action: 'forget' }
      const result = await gateway.execute(sessionId, command)
      return result.ok ? { ok: true, skippedSecrets: result.skippedSecrets ?? 0 } : { ok: false, isOutcomeUnknown: isOutcomeUnknown(result) }
    }
    : undefined
  // 草稿要按正在用的向量文件判断维度改没改，所以先读状态，已存的值直接从表单取
  const readSaved = () => { const { value, user } = form.getSnapshot(); return fieldsOf(value, user) }
  const semantic = useSemanticState(sessionId, form.getSnapshot().status === 'loading' ? undefined : readSaved().semanticEnabled, readSaved)
  const draft = useSettingsDraft(form, migrate, counts, semantic.vector)
  const { snapshot, fields: f, saved, edit } = draft
  const [tab, setTab] = useState<Tab>('what')
  const [isConfirming, setConfirming] = useState(false)
  const isRecordsInUse = isDialogueInUse(saved)
  const records = useDialogueRecords(sessionId, isRecordsInUse)
  const credential = gateway.useCredential(draft.saved.semanticApiKeyRef)
  const searchState = useSearchOutputState(sessionId, snapshot.status === 'loading' ? undefined : saved.searchOutputBudget)
  const outputCap = searchState?.searchOutput
  // 草稿可能同时开关原话收录，取消确认后进度仍要显示已保存的范围。
  const estimate = useSemanticState(sessionId, false, readSaved)
  const [isKeyNotCleared, setKeyNotCleared] = useState(false)
  const [keyDraft, setKeyDraft] = useState<KeyDraft>(NO_KEY_DRAFT)
  const [keyFailure, setKeyFailure] = useState<'save' | 'clear' | undefined>(undefined)
  // 开关关着时灰底块也照常展开：key 没写成、没清掉，或正在改不合要求的地址；到拨开关或保存成功为止，打字时不收起、不丢焦点
  const [isSemanticHeldOpen, setSemanticHeldOpen] = useState(false)
  const governanceOn = governanceEnabled(snapshot.value)
  // 模型选择器（体检、记忆梦境）只在体检开着时用得上；配置还在读时不知道用不用得上，先不问
  const choices = useModelChoices(sessionId, snapshot.status !== 'loading' && governanceOn)
  const root = useRef<HTMLDivElement>(null)
  // 确认框里点了保存：弹层关掉时保存按钮正置灰（保存中、存完没有改动），焦点还不回去，改落到保存行
  const isFocusingFooter = useRef(false)
  useEffect(() => {
    if (!isFocusingFooter.current || isConfirming) return
    isFocusingFooter.current = false
    root.current?.querySelector<HTMLElement>('.pm-form-footer')?.focus()
  })
  // 记忆页直达某一项：切到它的页签；配置读到、那一项画出来后滚过去，焦点落在它的步进按钮上
  const [focus, setFocus] = useState<SettingsFocus | undefined>(undefined)
  useEffect(() => {
    if (nav === undefined) return
    const take = () => {
      const next = nav.takeSettingsFocus()
      if (next === undefined) return
      setTab(FOCUS_TARGETS[next].tab)
      setFocus(next)
    }
    take()
    return nav.subscribe(take)
  }, [nav])
  useEffect(() => {
    if (focus === undefined) return
    const item = document.getElementById(`${id}-step-${FOCUS_TARGETS[focus].field}`)?.closest<HTMLElement>('.pm-setting')
    if (item == null) return
    setFocus(undefined)
    item.scrollIntoView?.({ block: 'center' })
    // 从「改 token 上限」来的要调高：焦点落在步进里最后一个能点的按钮（加号），到了上限才落在减号
    const buttons = item.querySelectorAll<HTMLElement>('[role="group"] button:not(:disabled)')
    buttons[buttons.length - 1]?.focus()
  })
  // 「前往存储」：切到「怎么管」、面板显示出来之后把焦点放到删除按钮上
  const isFocusingRecords = useRef(false)
  useEffect(() => {
    if (!isFocusingRecords.current || tab !== 'manage') return
    isFocusingRecords.current = false
    document.getElementById(`${id}-records-delete`)?.focus()
  })
  if (snapshot.status === 'loading') return <p className="pm-form-note" role="status">{t('settings.loading')}</p>

  const locked = !snapshot.writable || draft.saving
  // 打开语义检索、地址还空着：保存按钮置灰，保存行写缺什么（配置文件里本来就这样、没改这几项时不挡保存）
  const isSemanticUrlMissing = f.semanticEnabled && f.semanticBaseUrl.trim() === ''
    && SEMANTIC_FIELDS.some(key => draft.changed.has(key))
  const offHint = t('settings.governanceOff')
  const budgetInvalid = f.budget !== saved.budget && parsePositiveInt(f.budget) === undefined
  const sensitivity = SENSITIVITY_NUMBERS[f.sensitivity]
  const rules = retentionRulesOf(snapshot.value)
  const dropped = droppedTypes(saved, f, draft.migrations)
  // 开启、开着时换接口：确认框里带外发提醒和规模估算，估算回来前不让存
  const isSemanticNotice = f.semanticEnabled && (!saved.semanticEnabled || f.semanticBaseUrl.trim() !== saved.semanticBaseUrl.trim())
  // 开着、没换接口、改了维度：确认框里写要重算多少，估算回来前同样不让存
  const isDimensionsNotice = saved.semanticEnabled && f.semanticEnabled && !isSemanticNotice && draft.changed.has('semanticDimensions')
  const isEstimating = (isSemanticNotice || isDimensionsNotice) && (estimate.state.status === 'loading' || estimate.state.status === 'idle')
  // 换了接收方：已存的 key 要在新地址写进配置之前清掉；读不到 key 的状态时也先清，清不掉就不存
  const isChangingReceiver = isReceiverChanged(saved, f)
  const key = credential.state
  const isClearingKey = isChangingReceiver && (key === undefined || isKeyClearable(key))
  const isKeyDirty = isKeyDraftDirty(keyDraft)
  // 点了「清除」：保存时清掉已存的 key（换了地址时上面那条已经会清）
  const isUnsettingKey = isClearingKey || keyDraft.isClearing
  // 来自环境变量的 key 在这里清不掉，换地址后照样发给新地址
  const isEnvKeyFollowing = isChangingReceiver && key !== undefined && isKeyFromEnv(key)
  /** 确认框里改动列表下面的影响：不再新增哪几类、已开着的对话重新带入记忆、调高裁剪阈值等。 */
  const effects = [
    ...(dropped.length > 0 ? [t('settings.scene.dropHint', { types: typeNames(t, dropped.map(n => typeLabel(t, n, { customTypes: saved.customTypes }))) })] : []),
    ...(USAGE_FIELDS.some(key => draft.changed.has(key)) ? [t('settings.usage.reloadNote')] : []),
    // 打开自动清理：保存前说一句会清掉多少天以前的；天数不能用时服务端先不清理，不说
    ...(draft.changed.has('historyCleanup') && f.historyCleanup && rules.historyDays !== undefined
      ? [t(rules.historyDays === 1 ? 'settings.history.effect.one' : 'settings.history.effect', { days: rules.historyDays })]
      : []),
    ...(draft.changed.has('dreamsTier') || draft.changed.has('dreamsFocusTypes') ? [t('settings.dreams.effect')] : []),
    // 文件里的值会遮住同名环境变量，清除前宿主只能告诉我们当前生效的来源。
    ...(isClearingKey ? [t('settings.semantic.effectClearKey')] : []),
    ...(isUnsettingKey && keyDraft.text.trim() === '' ? [t('settings.semantic.effectFallbackKey', { ref: saved.semanticApiKeyRef })] : []),
    ...(isEnvKeyFollowing ? [t('settings.semantic.effectEnvKey', { ref: saved.semanticApiKeyRef })] : []),
    ...(saved.semanticEnabled && !f.semanticEnabled ? [t('settings.semantic.effectOff')] : []),
    // 开着、只换了模型：外发对象没变，不再过外发提醒，只说旧向量要删掉重算；连维度一起改时由 DimensionsNotice 说
    ...(saved.semanticEnabled && f.semanticEnabled && !isSemanticNotice && !isDimensionsNotice && f.semanticModel.trim() !== saved.semanticModel.trim()
      ? [t('settings.semantic.effectModel')]
      : []),
    ...(f.searchOutputBudget > SEARCH_OUTPUT_DEFAULT_CHARS && saved.searchOutputBudget <= SEARCH_OUTPUT_DEFAULT_CHARS ? [t('settings.searchOutput.effectRaise')] : []),
    ...(draft.changed.has('searchOutputBudget') && hasPassageLimit(snapshot.value) ? [t('settings.searchOutput.effectClearPassages')] : []),
  ]
  // 改动里维度的旧值写现在实际用的；换了模型又填回同一个数时，写成「512 → 512」看不出改了什么，改写换模型后框里的内容
  const usedDimensions = shownDimensions(saved, saved, semantic.vector)
  const dimensionsBefore = parseDimensions(usedDimensions) === parseDimensions(f.semanticDimensions ?? '') ? shownDimensions(saved, f, semantic.vector) : usedDimensions
  const historyLabel = historyLabelText(t, rules.historyDays)
  const changes = [
    ...(draft.dirty ? changeLines(t, { ...saved, semanticDimensions: dimensionsBefore }, f, draft.changed, draft.migrations, counts, historyLabel) : []),
    ...(isKeyDirty ? [t('settings.confirm.item', { label: t('settings.semantic.changeKey'), change: t(keyDraft.text.trim() !== '' ? 'settings.semantic.changeKeySet' : 'settings.semantic.changeKeyClear') })] : []),
  ]
  const dirtyTabs = changes.length === 0
    ? []
    : TABS.filter(name => TAB_FIELDS[name].some(key => draft.changed.has(key)) || (name === 'what' && Object.keys(draft.migrations).length > 0) || (name === 'how' && isKeyDirty))
  const discard = () => { draft.discard(); setKeyDraft(NO_KEY_DRAFT); setKeyFailure(undefined) }
  const tabLabel = (name: Tab) => t(`settings.group.${name}`)
  const tabItem = (name: Tab): SegmentedTab<Tab> => ({
    value: name,
    id: `${id}-tab-${name}`,
    panelId: `${id}-panel-${name}`,
    label: <>{tabLabel(name)}{dirtyTabs.includes(name) ? <span className="pm-dirty-dot" role="img" aria-label={t('settings.tabs.dirty')} /> : null}</>,
  })
  const onConfirmSave = async () => {
    isFocusingFooter.current = true
    setConfirming(false)
    setKeyNotCleared(false)
    setKeyFailure(undefined)
    // 旧 key 先清掉再写新地址：配置一写进去，服务端就按新地址发请求
    if (isUnsettingKey && !await credential.unset()) {
      if (isClearingKey) setKeyNotCleared(true)
      else setKeyFailure('clear')
      setSemanticHeldOpen(true)
      return
    }
    // 这次保存让对话原文记录库从用得上变成用不上：存好后原位问要不要删（库本来就没建时不问）
    const isDroppingRecords = isDialogueInUse(saved) && !isDialogueInUse(f)
    const isSemanticOn = f.semanticEnabled
    const ok = draft.dirty ? await draft.save() : true
    if (!ok) return
    if (isDroppingRecords) records.offerDelete()
    // 新 key 在地址写进配置之后写：和地址一起落盘，不会先存着等别的地址来用
    const text = keyDraft.text.trim()
    const isKeyFailed = text !== '' && !await credential.set(text)
    if (isKeyFailed) setKeyFailure('save')
    else setKeyDraft(NO_KEY_DRAFT)
    setSemanticHeldOpen(isKeyFailed)
    if (isSemanticOn) void semantic.load()
  }
  const panels: Record<Tab, ReactNode> = {
    what: (
      <SettingsCard>
        <SceneSection
          fields={f}
          saved={saved}
          migrations={draft.migrations}
          counts={counts}
          canMigrate={sessionId !== undefined}
          disabled={locked}
          now={() => now ?? Date.now()}
          onChange={edit}
        />
      </SettingsCard>
    ),
    how: (
      <>
        <SettingsSection title={t('settings.section.inject')} description={t('settings.section.injectDesc')}>
          <SettingsSideItem
            label={t('settings.budget.label')}
            htmlFor={`${id}-budget`}
            hint={t('settings.budget.hint')}
            info={<InfoPopover label={t('settings.budget.infoLabel')}>{t('settings.budget.info')}</InfoPopover>}
          >
            <TextField
              id={`${id}-budget`}
              value={f.budget}
              inputMode="numeric"
              disabled={locked}
              onChange={(budget) => { edit({ budget }) }}
              error={budgetInvalid ? t('settings.budget.invalid') : undefined}
            />
          </SettingsSideItem>
          <SettingsSideItem
            label={t('settings.overflow.label')}
            hint={t('settings.overflow.hint')}
            info={aboutInfo(t, 'settings.overflow.label', ['settings.overflow.relaxHint', 'settings.overflow.strictHint'])}
          >
            <SegmentedControl
              id={`${id}-overflow`}
              label={t('settings.overflow.label')}
              value={f.overflow}
              options={OVERFLOW_MODES.map(v => ({ value: v, label: t(`settings.overflow.${v}`) }))}
              disabled={locked}
              onChange={(overflow) => { edit({ overflow }) }}
            />
          </SettingsSideItem>
        </SettingsSection>
        <SettingsSection title={t('settings.section.search')} description={t('settings.section.searchDesc')}>
          <SettingsSideItem
            label={t('settings.source.label')}
            hint={t('settings.source.hint')}
            info={<InfoPopover label={t('settings.source.infoLabel')}><span>{t('settings.source.info')}</span></InfoPopover>}
            status={searchState?.hasHostSessionTools === true && isDialogueInUse(f)
              ? <p className="pm-setting-hint" role="status">{t('settings.source.hostTools')}</p>
              : undefined}
          >
            <SegmentedControl
              id={`${id}-source`}
              label={t('settings.source.label')}
              value={f.searchSource}
              options={SEARCH_SOURCES.map(v => ({ value: v, label: t(`settings.source.${v}`) }))}
              disabled={locked}
              onChange={(searchSource) => { edit({ searchSource }) }}
            />
          </SettingsSideItem>
          {/* 只查记忆时检索不碰原话，但按引用看原对话仍看这一项：换一句说明，开关照常能改 */}
          <SettingsSwitchItem
            label={t('settings.toolOutput.label')}
            htmlFor={`${id}-tool-output`}
            hint={t(f.searchSource === 'memory' ? 'settings.toolOutput.memoryOnly' : 'settings.toolOutput.hint')}
            info={f.searchSource === 'memory' ? undefined : aboutInfo(t, 'settings.toolOutput.label', ['settings.toolOutput.info.scope', 'settings.toolOutput.info.semantic', 'settings.toolOutput.info.reading'])}
          >
            <Switch id={`${id}-tool-output`} checked={f.searchToolOutput} disabled={locked} onChange={(searchToolOutput) => { edit({ searchToolOutput }) }} />
          </SettingsSwitchItem>
          <StepItem
            id={id}
            field="searchOutputBudget"
            fields={f}
            locked={locked}
            edit={edit}
            // 草稿改了还没保存时，新值还没试过，不显示
            status={outputCap?.result === 'failed' && f.searchOutputBudget === saved.searchOutputBudget
              ? <p className="pm-input-invalid" role="status">{t('settings.searchOutput.raiseFailed', { n: formatNumber(outputCap.effectiveChars) })}</p>
              : undefined}
          />
          <SemanticItems
            id={id}
            fields={f}
            saved={saved}
            edit={edit}
            lockedReason={!snapshot.writable ? t('settings.readOnly') : draft.saving ? t('settings.semantic.busy') : undefined}
            sessionId={sessionId}
            credential={credential}
            keyDraft={keyDraft}
            onToggle={(semanticEnabled) => { edit({ semanticEnabled }); setSemanticHeldOpen(false) }}
            isHeldOpen={isSemanticHeldOpen}
            onHoldOpen={() => { setSemanticHeldOpen(true) }}
            onKeyDraft={(next) => { setKeyDraft(next); setKeyFailure(undefined) }}
            keyFailure={keyFailure}
            progress={semantic.state}
            vector={semantic.vector}
            onRefresh={() => { void semantic.load() }}
            isKeyNotCleared={isKeyNotCleared}
            now={now ?? Date.now()}
          />
        </SettingsSection>
        <SettingsSection title={t('settings.section.check')} description={t('settings.section.checkDesc')}>
          <SettingsSideItem label={t('settings.evidence.label')} hint={t('settings.evidence.hint')} info={evidenceInfo(t, f.memoryQuotes)}>
            <SegmentedControl
              id={`${id}-evidence`}
              label={t('settings.evidence.label')}
              value={f.evidence}
              options={EVIDENCE_LEVELS.map(v => ({ value: v, label: t(`settings.evidence.${v}`) }))}
              disabled={locked}
              onChange={(evidence) => { edit({ evidence }) }}
            />
          </SettingsSideItem>
          {/* 只查原话时检索多数不返回记忆：换一句说明，开关照常能改 */}
          <SettingsSwitchItem
            label={t('settings.quotes.label')}
            htmlFor={`${id}-quotes`}
            hint={t(f.searchSource === 'dialogue' ? 'settings.quotes.dialogueOnly' : 'settings.quotes.hint')}
            info={f.searchSource === 'dialogue' ? undefined : aboutInfo(t, 'settings.quotes.label', ['settings.quotes.info.why', 'settings.quotes.info.cost'])}
          >
            <Switch id={`${id}-quotes`} checked={f.memoryQuotes} disabled={locked} onChange={(memoryQuotes) => { edit({ memoryQuotes }) }} />
          </SettingsSwitchItem>
        </SettingsSection>
      </>
    ),
    manage: (
      <>
        <SettingsSection
          title={t('settings.section.dreams')}
          description={t('settings.section.dreamsDesc')}
          badge={<Chip variant="neutral">{t('settings.experimental')}</Chip>}
        >
          <DreamsItems
            id={id}
            saved={saved}
            fields={f}
            counts={counts}
            locked={locked}
            offHint={governanceOn ? undefined : offHint}
            choices={choices}
            edit={edit}
            onOpen={() => { onOpenMemoryPage({ view: 'dreams', scope: ALL_SCOPE }) }}
          />
        </SettingsSection>
        <SettingsSection title={t('settings.section.checkup')} description={t('settings.section.checkupDesc')}>
          <ModelSelectionItem id={`${id}-checkup-model`} selectionKey="checkup" choices={choices} offHint={governanceOn ? undefined : offHint} />
          {/* 频率按范围在记忆页设；落在「全部」，默认频率在那里改 */}
          <SettingsSideItem label={t('settings.autoCheckup.label')} hint={governanceOn ? t('settings.autoCheckup.hint') : offHint} disabled={!governanceOn}>
            <SettingsHinted>
              {hintId => (
                <button type="button" className="pm-link pm-settings-link" aria-describedby={hintId} disabled={!governanceOn} onClick={() => { onOpenMemoryPage({ view: 'checkup', scope: ALL_SCOPE, section: 'settings' }) }}>
                  {t('settings.autoCheckup.link')}
                </button>
              )}
            </SettingsHinted>
          </SettingsSideItem>
          {/* 记忆页体检结果的「改 token 上限」直达这一项（SettingsFocus checkupTokenCap） */}
          <StepItem id={id} field="scanTokenCap" fields={f} locked={locked} offHint={governanceOn ? undefined : offHint} edit={edit} />
          <SettingsSideItem
            label={t('settings.target.label')}
            hint={governanceOn ? t('settings.target.hint') : offHint}
            info={governanceOn ? aboutInfo(t, 'settings.target.label', ['settings.target.pluginHint', 'settings.target.agentsHint']) : undefined}
            disabled={!governanceOn}
          >
            <SegmentedControl
              id={`${id}-target`}
              label={t('settings.target.label')}
              value={f.promoteTarget}
              options={PROMOTE_TARGETS.map(v => ({ value: v, label: t(`settings.target.${v}`) }))}
              disabled={locked || !governanceOn}
              onChange={(promoteTarget) => { edit({ promoteTarget }) }}
            />
          </SettingsSideItem>
          <SettingsSideItem
            label={t('settings.sensitivity.label')}
            hint={governanceOn ? t('settings.sensitivity.hint', { score: sensitivity.score, days: sensitivity.days }) : offHint}
            disabled={!governanceOn}
          >
            <SegmentedControl
              id={`${id}-sensitivity`}
              label={t('settings.sensitivity.label')}
              value={f.sensitivity}
              options={SENSITIVITIES.map(v => ({ value: v, label: t(`settings.sensitivity.${v}`) }))}
              disabled={locked || !governanceOn}
              onChange={(next) => { edit({ sensitivity: next }) }}
            />
          </SettingsSideItem>
        </SettingsSection>
        <SettingsSection title={t('settings.section.storage')} description={t('settings.section.storageDesc')}>
          <SettingsItem label={t('settings.root.label')} hint={t('settings.root.hint')}>
            <MemoryRoot configured={configuredRoot(snapshot.value)} />
          </SettingsItem>
          <DialogueRecordsItem records={records} isInUse={isRecordsInUse} deleteId={`${id}-records-delete`} />
          <SettingsSwitchItem
            label={historyLabel}
            htmlFor={`${id}-history`}
            hint={historyHintText(t, rules.historyDays)}
            info={(
              <InfoPopover label={t('settings.history.infoLabel')}>
                <span>{t('settings.history.info.what')}</span>
                <span>{t('settings.history.info.cleanup')}</span>
              </InfoPopover>
            )}
          >
            <Switch id={`${id}-history`} checked={f.historyCleanup} disabled={locked} onChange={(historyCleanup) => { edit({ historyCleanup }) }} />
          </SettingsSwitchItem>
          <SettingsSideItem
            label={t('settings.deleted.label')}
            hint={t(rules.days === 1 ? 'settings.deleted.hint.one' : 'settings.deleted.hint', { days: rules.days })}
          >
            <SettingsHinted>
              {hintId => <button type="button" className="pm-link pm-settings-link" aria-describedby={hintId} onClick={() => { onOpenMemoryPage({ view: 'deleted', scope: ALL_SCOPE }) }}>{t('settings.deleted.open')}</button>}
            </SettingsHinted>
          </SettingsSideItem>
        </SettingsSection>
      </>
    ),
    look: (
      <SettingsCard>
        <SettingsSideItem label={t('settings.accent.label')}>
          <SegmentedControl
            id={`${id}-accent`}
            label={t('settings.accent.label')}
            value={f.accent}
            options={ACCENTS.map(v => ({ value: v, label: t(`settings.accent.${v}`) }))}
            disabled={locked}
            onChange={(accent) => { edit({ accent }) }}
          />
        </SettingsSideItem>
        <SettingsSwitchItem
          label={t('settings.timeline.label')}
          htmlFor={`${id}-timeline`}
          hint={t('settings.timeline.hint')}
          badge={<Chip variant="neutral">{t('settings.experimental')}</Chip>}
        >
          <Switch id={`${id}-timeline`} checked={f.timelineView} disabled={locked} onChange={(timelineView) => { edit({ timelineView }) }} />
        </SettingsSwitchItem>
        <FeedbackItem />
      </SettingsCard>
    ),
  }

  return (
    <div ref={root} className="pm-settings">
      <StatusCard governanceEnabled={governanceOn} onOpen={onOpenMemoryPage} {...(now !== undefined ? { now } : {})} />
      <SettingsForm
        state={{
          available: snapshot.status === 'ready', writable: snapshot.writable, dirty: draft.dirty || isKeyDirty,
          invalid: draft.invalid, saving: draft.saving, failed: draft.outcome === 'failed',
        }}
        pending={isSemanticUrlMissing ? t('settings.semantic.urlMissing') : changes.length > 0 ? t('settings.unsavedIn', { n: changes.length, tabs: dirtyTabs.map(tabLabel).join(t('settings.scene.listSep')) }) : undefined}
        onSave={async () => {
          if (isChangingReceiver) await credential.refresh()
          setConfirming(true)
          if (isSemanticNotice || isDimensionsNotice) void estimate.load(isDialogueInUse(f))
        }}
        onDiscard={discard}
      >
        <div className="pm-settings-tabs">
          <SegmentedTabs
            label={t('settings.tabs')}
            value={tab}
            onChange={setTab}
            items={[tabItem('what'), tabItem('how'), tabItem('manage'), tabItem('look')]}
          />
        </div>
        {TABS.map(name => (
          <div key={name} role="tabpanel" id={`${id}-panel-${name}`} aria-labelledby={`${id}-tab-${name}`} hidden={name !== tab}>
            {panels[name]}
          </div>
        ))}

        {draft.outcome === 'conflict'
          ? (
            <div className="pm-settings-conflict" role="alert">
              <p>{t('settings.conflict')}</p>
              <Button onClick={discard}>{t('settings.conflict.reload')}</Button>
            </div>
          )
          : null}
        <MigrationNote draft={draft} />
        {records.isOffered && tab !== 'manage'
          ? (
            // 保存多半停在「怎么用」，存储在「怎么管」：在四页之外提一句，删除仍到存储里原位确认
            <p className="pm-settings-records-note" role="status">
              <span>{t('settings.records.unused')}</span>
              <button type="button" className="pm-link pm-settings-link" onClick={() => { isFocusingRecords.current = true; setTab('manage') }}>{t('settings.records.goto')}</button>
            </p>
          )
          : null}
      </SettingsForm>
      {isConfirming
        ? (
          <Dialog
            title={t('settings.confirm.title')}
            closeLabel={t('settings.confirm.close')}
            onClose={() => { setConfirming(false) }}
            footer={(
              <>
                <Button onClick={() => { setConfirming(false) }}>{t('settings.confirm.cancel')}</Button>
                <Button
                  variant="primary"
                  unavailable={isEstimating ? t('settings.semantic.confirmScaleLoading') : undefined}
                  onClick={() => { void onConfirmSave() }}
                >
                  {t('settings.confirm.save')}
                </Button>
              </>
            )}
          >
            <ul className="pm-settings-changes">
              {changes.map(line => <li key={line}>{line}</li>)}
            </ul>
            {isSemanticNotice ? <SemanticNotice baseUrl={f.semanticBaseUrl} estimate={estimate.state} /> : null}
            {isDimensionsNotice ? <DimensionsNotice baseUrl={f.semanticBaseUrl} estimate={estimate.state} /> : null}
            {effects.length > 0 ? <div className="pm-settings-effects">{effects.map(text => <p key={text}>{text}</p>)}</div> : null}
          </Dialog>
        )
        : null}
    </div>
  )
}

const onOff = (t: Translate, isOn: boolean) => t(isOn ? 'settings.on' : 'settings.off')

/** 「更多运行条件」里收着的三项（按页面上的顺序）。 */
const DREAMS_MORE = ['dreamsMinChanges', 'dreamsMinMessages', 'dreamsIdleMinutes'] as const

/** 六个步进项各自的文案：标签、值（valueOne 是 n 为 1 时的单数，检索上限读出来不会小于 3,000、体检上限按 token 计，都没有）、两个按钮的读屏名、说明、项名后「i」里的各段。 */
const STEP_TEXT: Record<StepField, { label: LocaleKey; value: LocaleKey; valueOne?: LocaleKey; less: LocaleKey; more: LocaleKey; hint?: LocaleKey; info?: readonly LocaleKey[] }> = {
  searchOutputBudget: {
    label: 'settings.searchOutput.label', value: 'settings.searchOutput.value',
    less: 'settings.searchOutput.less', more: 'settings.searchOutput.more',
    info: ['settings.searchOutput.info.raise', 'settings.searchOutput.info.others', 'settings.searchOutput.info.restart'],
  },
  dreamsIntervalDays: {
    label: 'settings.dreamsInterval.label', value: 'settings.dreamsInterval.value', valueOne: 'settings.dreamsInterval.value.one',
    less: 'settings.dreamsInterval.less', more: 'settings.dreamsInterval.more', hint: 'settings.dreamsInterval.hint',
    info: ['settings.dreamsInterval.info.manual', 'settings.dreamsInterval.info.range', 'settings.dreamsInterval.info.retry'],
  },
  dreamsMinChanges: {
    label: 'settings.dreamsChanges.label', value: 'settings.dreamsChanges.value', valueOne: 'settings.dreamsChanges.value.one',
    less: 'settings.dreamsChanges.less', more: 'settings.dreamsChanges.more', hint: 'settings.dreamsChanges.hint',
    info: ['settings.dreamsChanges.info.either', 'settings.dreamsChanges.info.range'],
  },
  dreamsMinMessages: {
    label: 'settings.dreamsMessages.label', value: 'settings.dreamsMessages.value', valueOne: 'settings.dreamsMessages.value.one',
    less: 'settings.dreamsMessages.less', more: 'settings.dreamsMessages.more', hint: 'settings.dreamsMessages.hint',
    info: ['settings.dreamsMessages.info.either', 'settings.dreamsMessages.info.scope', 'settings.dreamsMessages.info.range'],
  },
  dreamsIdleMinutes: {
    label: 'settings.dreamsIdle.label', value: 'settings.dreamsIdle.value', valueOne: 'settings.dreamsIdle.value.one',
    less: 'settings.dreamsIdle.less', more: 'settings.dreamsIdle.more', hint: 'settings.dreamsIdle.hint',
    info: ['settings.dreamsIdle.info.scope', 'settings.dreamsIdle.info.range'],
  },
  scanTokenCap: {
    label: 'settings.scanTokenCap.label', value: 'settings.scanTokenCap.value',
    less: 'settings.scanTokenCap.less', more: 'settings.scanTokenCap.more', hint: 'settings.scanTokenCap.hint',
    info: ['settings.scanTokenCap.info.dreams', 'settings.scanTokenCap.info.rest', 'settings.scanTokenCap.info.range'],
  },
}

/** 步进项的值：照实写，配置文件里写的小数（0.5 天）照显示，不像 formatNumber 那样取整。 */
function stepValueText(t: Translate, field: StepField, n: number): string {
  const text = STEP_TEXT[field]
  return t(n === 1 && text.valueOne !== undefined ? text.valueOne : text.value, { n: n.toLocaleString('en-US') })
}

/**
 * 六个步进项之一：值、范围、一步取 STEP_RANGES，读出的值照实显示（范围外的也是），点一下落到范围里相邻的整格。
 * isEdited 时项名后带「已改」小标签（只用于「更多运行条件」里的项）。offHint 是用不上的原因：给了就整项置灰、说明换成它、不出「i」。
 * status 是说明下面的状态行。
 */
function StepItem({ id, field, fields, isEdited = false, locked, offHint, status, edit }: {
  id: string
  field: StepField
  fields: SettingsFields
  isEdited?: boolean
  locked: boolean
  offHint?: string | undefined
  status?: ReactNode
  edit: (patch: Partial<SettingsFields>) => void
}) {
  const t = useT()
  const text = STEP_TEXT[field]
  const range = STEP_RANGES[field]
  const value = fields[field]
  const labelId = `${id}-step-${field}`
  return (
    <SettingsSideItem
      label={t(text.label)}
      labelId={labelId}
      hint={offHint ?? (text.hint === undefined ? undefined : t(text.hint))}
      status={status}
      info={offHint === undefined && text.info !== undefined ? aboutInfo(t, text.label, text.info) : undefined}
      disabled={offHint !== undefined}
      badge={isEdited ? <span className="pm-scene-tag">{t('settings.more.editedTag')}</span> : undefined}
    >
      <Stepper
        labelledBy={labelId}
        value={stepValueText(t, field, value)}
        lessLabel={t(text.less)}
        moreLabel={t(text.more)}
        canLess={value > range.min}
        canMore={value < range.max}
        disabled={locked || offHint !== undefined}
        onStep={(direction) => { edit({ [field]: stepInRange(value, direction, range) }) }}
      />
    </SettingsSideItem>
  )
}

/** 核对溯源策略的「i」：三档各一段；附带出处原话开着时再补一段先看附带原话。 */
function evidenceInfo(t: Translate, hasQuotes: boolean): ReactNode {
  return (
    <InfoPopover label={t('settings.evidence.infoLabel')}>
      <span>{t('settings.evidence.offHint')}</span>
      <span>{t('settings.evidence.strictHint')}</span>
      <span>{t('settings.evidence.activeHint')}</span>
      {hasQuotes ? <span>{t('settings.evidence.quotesNote')}</span> : null}
    </InfoPopover>
  )
}

/** 自动清理历史版本的开关名：天数取实际生效的保留期；配置文件里的天数不能用时不写天数。 */
function historyLabelText(t: Translate, days: number | undefined): string {
  if (days === undefined) return t('settings.history.labelUnusable')
  return t(days === 1 ? 'settings.history.label.one' : 'settings.history.label', { days })
}

/**
 * 自动清理历史版本的常驻说明，不随开关变：默认长期保留、打开后清掉多少天以前的（天数不能用时换成先不清理）。
 * 历史版本是什么、在哪看、到期直接清掉放在名称后的「i」里。
 */
function historyHintText(t: Translate, days: number | undefined): string {
  if (days === undefined) return t('settings.history.hintUnusable')
  return t(days === 1 ? 'settings.history.hint.one' : 'settings.history.hint', { days })
}

/** search-output-state 里设置页用的两项；没有 hasHostSessionTools 是判断不了（0.4.0 之前的 DeepSeek Harness）。 */
type SearchState = Pick<Extract<MemoryCommandResult, { ok: true }>, 'searchOutput' | 'hasHostSessionTools'>

/**
 * 检索输出上限的生效情况和官方会话工具开没开（search-output-state）：打开设置页、换会话、保存的字数变了（在这里保存或别处改的）时各查一次。
 * 只交回查的正是现在这个会话、这个保存值的结果；配置还在读、没有会话、命令失败、还没回来时为 undefined。
 * @param savedChars 已保存的字数；配置还在读时为 undefined，先不查。
 */
function useSearchOutputState(sessionId: string | undefined, savedChars: number | undefined): SearchState | undefined {
  const gateway = useGateway()
  const [checked, setChecked] = useState<{ sessionId: string; savedChars: number; state: SearchState | undefined } | undefined>(undefined)
  useEffect(() => {
    if (sessionId === undefined || savedChars === undefined) return
    let isCurrent = true
    void gateway.execute(sessionId, { cmd: 'search-output-state' }).then((result) => {
      if (isCurrent) setChecked({ sessionId, savedChars, state: result.ok ? result : undefined })
    })
    return () => { isCurrent = false }
  }, [gateway, sessionId, savedChars])
  return checked?.sessionId === sessionId && checked?.savedChars === savedChars ? checked?.state : undefined
}

/**
 * 能选的模型：打开设置页、第一次有模型选择器用得上时问一次（list-models），体检和记忆梦境两个选择器共用。
 * 换了会话按新会话重问，之前会话的回复晚到不算数；undefined = 还没问、还在读或会话没了。
 */
function useModelChoices(sessionId: string | undefined, isNeeded: boolean): ModelChoices | 'failed' | undefined {
  const gateway = useGateway()
  const [loaded, setLoaded] = useState<{ sessionId: string; choices: ModelChoices | 'failed' } | undefined>()
  const requested = useRef<string | undefined>(undefined)
  // 现在的会话；卸载后为 undefined
  const current = useRef<string | undefined>(sessionId)
  useEffect(() => {
    current.current = sessionId
    return () => { current.current = undefined }
  }, [sessionId])
  useEffect(() => {
    if (sessionId === undefined || !isNeeded || requested.current === sessionId) return
    requested.current = sessionId
    void gateway.execute(sessionId, { cmd: 'list-models' }).then((result) => {
      if (current.current === sessionId) setLoaded({ sessionId, choices: result.ok ? result.providers ?? [] : 'failed' })
    })
  }, [gateway, sessionId, isNeeded])
  return loaded !== undefined && loaded.sessionId === sessionId ? loaded.choices : undefined
}

// key 的引用名只在配置文件里改，确认框只列页面上能编辑的字段。
type VisibleField = Exclude<keyof SettingsFields, 'semanticApiKeyRef'>

/** 确认弹窗的行，按页面上的顺序；值写成界面上的叫法。 */
const FIELD_LABELS: Record<VisibleField, LocaleKey> = {
  template: 'settings.confirm.current',
  scenes: 'settings.confirm.scenes',
  removedPresets: 'settings.confirm.presets',
  customTypes: 'settings.types.label',
  // 通用类型的两项合成一行，由 builtinDecayDays 那一行写（changeLines），builtinTypeOverrides 自己不出行
  builtinDecayDays: 'settings.confirm.generalTypes',
  builtinTypeOverrides: 'settings.confirm.generalTypes',
  budget: 'settings.budget.label',
  overflow: 'settings.overflow.label',
  searchSource: 'settings.source.label',
  searchToolOutput: 'settings.toolOutput.label',
  searchOutputBudget: 'settings.searchOutput.label',
  evidence: 'settings.evidence.label',
  memoryQuotes: 'settings.quotes.label',
  dreamsTier: 'settings.dreamsTier.label',
  dreamsFocusTypes: 'settings.dreamsFocus.short',
  // 两项合成一行，由 dreamsRetention 那一行写（changeLines），dreamsKeep 自己不出行
  dreamsRetention: 'settings.dreamsSessions.label',
  dreamsKeep: 'settings.dreamsSessions.label',
  dreamsIntervalDays: 'settings.dreamsInterval.label',
  dreamsWeeklyCap: 'settings.dreamsCap.label',
  dreamsMinChanges: 'settings.dreamsChanges.label',
  dreamsMinMessages: 'settings.dreamsMessages.label',
  dreamsIdleMinutes: 'settings.dreamsIdle.label',
  scanTokenCap: 'settings.scanTokenCap.label',
  promoteTarget: 'settings.target.label',
  sensitivity: 'settings.sensitivity.label',
  // 开关名带实际生效的天数，确认框那一行由 changeLines 换成同一个名字
  historyCleanup: 'settings.history.labelUnusable',
  accent: 'settings.accent.label',
  timelineView: 'settings.timeline.label',
  semanticEnabled: 'settings.semantic.enabled',
  semanticBaseUrl: 'settings.semantic.changeBaseUrl',
  semanticModel: 'settings.semantic.changeModel',
  semanticDimensions: 'settings.semantic.changeDimensions',
}

function valueText(t: Translate, key: Exclude<VisibleField, ListFields>, fields: SettingsFields): string {
  switch (key) {
    case 'template': return sceneLabel(t, fields.template, fields.scenes)
    case 'budget': return String(parsePositiveInt(fields.budget) ?? fields.budget)
    case 'overflow': return t(`settings.overflow.${fields.overflow}`)
    case 'evidence': return t(`settings.evidence.${fields.evidence}`)
    case 'sensitivity': return t(`settings.sensitivity.${fields.sensitivity}`)
    case 'promoteTarget': return t(`settings.target.${fields.promoteTarget}`)
    case 'searchSource': return t(`settings.source.${fields.searchSource}`)
    case 'searchToolOutput': return onOff(t, fields.searchToolOutput)
    case 'memoryQuotes': return onOff(t, fields.memoryQuotes)
    case 'historyCleanup': return onOff(t, fields.historyCleanup)
    case 'accent': return t(`settings.accent.${fields.accent}`)
    case 'timelineView': return onOff(t, fields.timelineView)
    case 'semanticEnabled': return onOff(t, fields.semanticEnabled)
    case 'semanticBaseUrl':
    case 'semanticModel':
      return fields[key].trim() === '' ? t('settings.semantic.empty') : fields[key].trim()
    case 'semanticDimensions': {
      const dimensions = parsePositiveInt(fields.semanticDimensions ?? '')
      return dimensions === undefined ? t('settings.semantic.dimensionsOwn') : formatNumber(dimensions)
    }
    case 'dreamsWeeklyCap': return capText(t, fields.dreamsWeeklyCap)
    case 'dreamsRetention':
    case 'dreamsKeep':
      return sessionsText(t, fields.dreamsRetention, String(parsePositiveInt(fields.dreamsKeep) ?? fields.dreamsKeep))
    case 'dreamsTier': return isTier(fields.dreamsTier) ? t(`settings.dreamsTier.${fields.dreamsTier}`) : t('settings.history.unknownValue', { value: fields.dreamsTier })
    case 'searchOutputBudget':
    case 'dreamsIntervalDays':
    case 'dreamsMinChanges':
    case 'dreamsMinMessages':
    case 'dreamsIdleMinutes':
    case 'scanTokenCap':
      return stepValueText(t, key, fields[key])
  }
}

/** 用量上限的显示：0 是配置文件里写的不设上限。 */
function capText(t: Translate, cap: number): string {
  return cap === 0 ? t('settings.dreamsCap.noCap') : t('settings.dreamsCap.value', { n: formatNumber(cap) })
}

/** 跑完的梦境会话怎么留：选项的读屏名、确认框里的说法。 */
function sessionsText(t: Translate, retention: SettingsFields['dreamsRetention'], n: string): string {
  return t(`settings.dreamsSessions.${retention}`, { n })
}

function isTier(value: string): value is (typeof DREAMS_TIERS)[number] {
  return (DREAMS_TIERS as readonly string[]).includes(value)
}

/** 新增、修改、恢复默认、删除、恢复几段汇总（名字已转成界面上的叫法）。 */
function partsText(t: Translate, parts: Partial<Record<'added' | 'edited' | 'reset' | 'removed' | 'restored', string[]>>): string {
  return (['added', 'edited', 'reset', 'removed', 'restored'] as const)
    .filter(kind => (parts[kind]?.length ?? 0) > 0)
    .map(kind => t(`settings.confirm.${kind}`, { names: typeNames(t, parts[kind]!) }))
    .join(t('settings.confirm.partSep'))
}

/** @param historyLabel 自动清理历史版本那一行的名字：带实际生效的天数，和页面上的开关名一致。 */
function changeLines(t: Translate, saved: SettingsFields, fields: SettingsFields, changed: ReadonlySet<keyof SettingsFields>,
  migrations: Migrations, counts: MemoryCounts, historyLabel: string): string[] {
  // 改过的预设存在 customTypes 里，所以 customTypes 变了也要看预设那一行；通用类型同理，两项都写在 builtinDecayDays 那一行
  const isChanged = (key: keyof SettingsFields) => changed.has(key)
    || (key === 'removedPresets' && changed.has('customTypes')) || (key === 'builtinDecayDays' && changed.has('builtinTypeOverrides'))
    || (key === 'dreamsRetention' && changed.has('dreamsKeep'))
  const lines = (Object.keys(FIELD_LABELS) as VisibleField[]).filter(isChanged).map((key) => {
    let change: string
    if (key === 'removedPresets') {
      const parts = presetTypeChanges(saved, fields)
      change = partsText(t, {
        edited: parts.edited.map(n => typeLabel(t, n, { customTypes: fields.customTypes })),
        reset: parts.reset.map(n => typeLabel(t, n, { customTypes: saved.customTypes })),
        removed: parts.removed.map(n => typeLabel(t, n, { customTypes: saved.customTypes })),
        restored: parts.restored.map(n => typeLabel(t, n, {})),
      })
    } else if (key === 'customTypes') {
      // 跟着改名的那一对由迁移行写，不再写成「新增」「删除」
      const moved = Object.entries(migrations).flatMap(([from, m]) => m.action === 'retype' ? [from, m.to] : [])
      const without = (types: SettingsFields['customTypes']) => Object.fromEntries(Object.entries(types).filter(([name]) => !moved.includes(name)))
      change = partsText(t, customTypeChanges(without(saved.customTypes), without(fields.customTypes)))
    } else if (key === 'builtinTypeOverrides' || key === 'dreamsKeep') {
      change = ''
    } else if (key === 'builtinDecayDays') {
      const days = (n: number | null) => n === null ? t('settings.types.periodNone') : t('settings.types.periodDays', { n })
      // 修改、恢复默认和预设那一行同一套说法、按类分组；只改了周期的逐类写前后天数
      const changes = builtinTypeChanges(saved, fields)
      const labels = (kind: 'edited' | 'reset') => changes.filter(c => c.kind === kind).map(c => typeLabel(t, c.name, {}))
      const periods = changes.flatMap(c => c.kind === 'period'
        ? [t('settings.confirm.period', { name: typeNames(t, [typeLabel(t, c.name, {})]), from: days(c.from), to: days(c.to) })]
        : [])
      change = [partsText(t, { edited: labels('edited'), reset: labels('reset') }), ...periods].filter(part => part !== '').join(t('settings.confirm.partSep'))
    } else if (key === 'dreamsFocusTypes') {
      const names = (list: readonly string[]) => typeNames(t, list.map(n => typeLabel(t, n, { customTypes: fields.customTypes })))
      const before = focusTypesBefore(saved, fields, counts)
      const after = focusTypesIn(fields, counts)
      const added = after.filter(n => !before.includes(n))
      const removed = before.filter(n => !after.includes(n))
      change = [
        ...(added.length > 0 ? [t('settings.dreamsFocus.added', { names: names(added) })] : []),
        ...(removed.length > 0 ? [t('settings.dreamsFocus.removed', { names: names(removed) })] : []),
      ].join(t('settings.confirm.partSep'))
    } else if (key === 'scenes') {
      const ids = sceneChanges(saved.scenes, fields.scenes)
      change = partsText(t, {
        added: ids.added.map(sid => sceneLabel(t, sid, fields.scenes)),
        edited: ids.edited.map(sid => sceneLabel(t, sid, fields.scenes)),
        removed: ids.removed.map(sid => sceneLabel(t, sid, saved.scenes)),
      })
    } else {
      change = t('settings.confirm.change', { from: valueText(t, key, saved), to: valueText(t, key, fields) })
    }
    const label = key === 'historyCleanup' ? historyLabel : t(FIELD_LABELS[key])
    return change === '' ? '' : t('settings.confirm.item', { label, change })
  }).filter(line => line !== '')
  for (const [from, m] of Object.entries(migrations)) {
    // 上次没迁完的：配置里已经是新名字，取新名字的中文名
    const label = saved.customTypes[from]?.label ?? (m.action === 'retype' ? fields.customTypes[m.to]?.label : undefined) ?? typeLabel(t, from, {})
    const n = counts?.get(from)
    if (m.action === 'forget') lines.push(t('settings.confirm.forget', { label }))
    else lines.push(n === undefined ? t('settings.confirm.retypeUnknown', { label, to: m.to }) : t('settings.confirm.retype', { label, to: m.to, n }))
  }
  return lines
}

/** 各类型名下的记忆条数（全库：全部记忆加最近删除）。全部记忆视图读不到时 undefined；最近删除还没生成按没有。 */
function useMemoryCounts(session: ReturnType<ReturnType<typeof useGateway>['useSession']>): MemoryCounts {
  const gateway = useGateway()
  const library = gateway.useView(session, 'library')
  const deleted = gateway.useView(session, 'deleted')
  if (library.status !== 'ready' || (deleted.status !== 'ready' && deleted.status !== 'missing')) return undefined
  const counts = new Map<string, number>()
  const add = (type: string) => { counts.set(type, (counts.get(type) ?? 0) + 1) }
  for (const group of library.data.layers) for (const memory of group.items) add(memory.type)
  if (deleted.status === 'ready') for (const item of deleted.data.items) add(item.memory.type)
  return counts
}

/** 保存后迁移已有记忆的状态：执行中、失败可重试、结果不明（中性说法，同样可重试）、含密钥没移走的条数。 */
function MigrationNote({ draft }: { draft: ReturnType<typeof useSettingsDraft> }) {
  const t = useT()
  const { migration } = draft
  if (migration.status === 'running') return <p className="pm-form-note pm-settings-note" role="status">{t('settings.migration.running')}</p>
  if (migration.status === 'failed') {
    return (
      <div className="pm-settings-conflict" role="alert">
        <p>{t('settings.migration.failed')}</p>
        <Button onClick={() => { void draft.retryMigrations() }}>{t('settings.migration.retry')}</Button>
      </div>
    )
  }
  if (migration.status === 'unknown') {
    return (
      <div className="pm-settings-conflict" role="status">
        <p>{t('command.outcomeUnknown')}</p>
        <Button onClick={() => { void draft.retryMigrations() }}>{t('settings.migration.retry')}</Button>
      </div>
    )
  }
  if (migration.status === 'done' && migration.skippedSecrets > 0) {
    return <p className="pm-form-note pm-settings-note" role="status">{t('settings.migration.secrets', { n: migration.skippedSecrets })}</p>
  }
  return null
}

/** 两个模型选择项各自的文案：标签、「跟随」的叫法、能选时的说明和「i」、读不出时的说明。 */
const SELECTION_TEXT: Record<ModelSelectionKey, { label: LocaleKey; follow: LocaleKey; hint: LocaleKey; info?: LocaleKey; unreadable: LocaleKey }> = {
  checkup: { label: 'settings.checkupModel.label', follow: 'settings.checkupModel.follow', hint: 'settings.checkupModel.hint', info: 'settings.checkupModel.info', unreadable: 'settings.checkupModel.unreadable' },
  dreams: { label: 'settings.dreamsModel.label', follow: 'settings.dreamsModel.follow', hint: 'settings.dreamsModel.hint', unreadable: 'settings.dreamsModel.unreadable' },
}

/**
 * 模型选择一项：体检用的模型（自动体检和记忆页的立即体检都用它）、记忆梦境用的模型。改了立即存，不进保存行：
 * 存在插件的共享设置里（set-model-selection，按 selectionKey 分开存），几个 DeepSeek Harness 进程读同一份。
 * 当前值取体检视图的 selections；视图还在读、没读到、没有 selections（上一个发布版的进程写的）时不知道存的是什么，显示「正在读取…」「无法确认当前选择」并置灰，不当成跟随。
 * 存的选择读不出时显示「读不出当前选择」加一句说明，重新选一次就恢复。
 * 能选的模型由页面问一次后传进来。没有会话、用不上（offHint 给原因）时置灰，说明换成原因。
 *
 * 连续选时保存一个接一个发：同一时刻只有一个在途，在途时再选的只记最后一次，等在途的回来再发，服务端收到的顺序就是选的顺序。
 * 刚选的值先显示出来，直到以视图为准：最后一次保存没存上时退回视图里的值并提示；连接断了、结果不明时同样以视图为准，写一句中性说法；
 * 存好之后视图再变一次（这里存好后重写、或别的窗口改了）就以视图为准。在途或排着的保存回来之前，视图怎么变都先显示刚选的。
 */
function ModelSelectionItem({ id, selectionKey, choices, offHint }: {
  id: string
  selectionKey: ModelSelectionKey
  choices: ModelChoices | 'failed' | undefined
  /** 用不上的原因（体检关了…）；undefined = 用得上。 */
  offHint: string | undefined
}) {
  const t = useT()
  const gateway = useGateway()
  const session = gateway.useSession(undefined)
  const view = gateway.useView(session, 'checkups')
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  const text = SELECTION_TEXT[selectionKey]
  // 刚选、还没以视图为准时显示的值；isSaved = 最后一次保存已经存好
  const [chosen, setChosen] = useState<{ value: ModelSelection | null; isSaved: boolean } | undefined>()
  /** 最后一次保存没成功：没存上，或连接断了、结果不明。 */
  const [failure, setFailure] = useState<'failed' | 'unknown'>()
  // 有保存在途时不为 undefined；next 是在途时又选的最后一次，等在途的回来再发
  const saving = useRef<{ next?: { sessionId: string; value: ModelSelection | null } } | undefined>(undefined)
  const data = view.status === 'ready' ? view.data : undefined
  // 「没选」只认视图里的 null；视图还在读、没读到、或是上一个发布版的进程写的（没有 selections）都算不知道，不当成跟随
  // 记忆梦境那一份可缺省（上一个发布版的进程写的视图没有），同样算不知道
  const saved: PickerValue = data?.selections !== undefined ? (data.selections[selectionKey] === undefined ? 'unknown' : data.selections[selectionKey]) : view.status === 'loading' && sessionId !== undefined ? 'loading' : 'unknown'
  // 知道存的是什么才能改；不知道时刚选的值也不显示、不发保存。保存回来时按那一刻算，所以记在 ref 里
  const isKnown = saved !== 'loading' && saved !== 'unknown'
  const isKnownNow = useRef(isKnown)
  isKnownNow.current = isKnown
  // 存好之后视图再变一次，就以视图为准
  useEffect(() => { setChosen(c => (c?.isSaved === true ? undefined : c)) }, [data])

  const save = (target: string, value: ModelSelection | null) => {
    saving.current = {}
    void gateway.execute(target, { cmd: 'set-model-selection', key: selectionKey, selection: value })
      .then(result => (result.ok ? 'ok' : isOutcomeUnknown(result) ? 'unknown' : 'failed'), () => 'failed' as const).then((outcome) => {
        // 在途时又选了：接着发最后选的那个，这次的结果不再算数（成败都不改显示、不提示）。
        // 这时已经不知道存的是什么：排着的那次不发，按没存上提示
        const next = saving.current?.next
        if (next !== undefined && isKnownNow.current) { save(next.sessionId, next.value); return }
        saving.current = undefined
        if (next !== undefined) { setChosen(undefined); setFailure('failed'); return }
        if (outcome === 'ok') setChosen(c => (c === undefined ? c : { ...c, isSaved: true }))
        else { setChosen(undefined); setFailure(outcome) }
      })
  }
  const onChange = (next: ModelSelection | null) => {
    if (sessionId === undefined || !isKnownNow.current) return
    setFailure(undefined)
    setChosen({ value: next, isSaved: false })
    if (saving.current !== undefined) saving.current.next = { sessionId, value: next }
    else save(sessionId, next)
  }
  const isOff = offHint !== undefined
  const value = isKnown && chosen !== undefined ? chosen.value : saved
  const hint = offHint ?? (sessionId === undefined ? t('settings.checkupModel.noSession') : t(text.hint))
  // 「i」和列表、保存、读不出的提示只在能选的时候写：会话没了、用不上时说明已经换成原因
  const isNoted = !isOff && sessionId !== undefined
  // 有提供方这次没读到：一个模型都没读到时整体说没读到，读到了一部分时点名没读到的提供方
  const unread = choices === undefined || choices === 'failed' ? [] : choices.filter(p => p.listFailed === true)
  const isListFailed = choices === 'failed' || (unread.length > 0 && unread.length === choices?.length)
  return (
    <SettingsSideItem
      label={t(text.label)}
      htmlFor={id}
      hint={hint}
      info={isNoted && text.info !== undefined ? aboutInfo(t, text.label, [text.info]) : undefined}
      disabled={isOff}
      status={isNoted
        ? (
          <>
            {value === 'unreadable' ? <p className="pm-setting-note" role="status">{t(text.unreadable)}</p> : null}
            {value === 'unknown' ? <p className="pm-setting-note" role="status">{t('settings.model.unknownNote')}</p> : null}
            {isListFailed ? <p className="pm-setting-hint" role="status">{t('settings.checkupModel.listFailed')}</p> : null}
            {!isListFailed && unread.length > 0
              ? <p className="pm-setting-hint" role="status">{t('settings.checkupModel.listPartial', { providers: unread.map(p => p.name).join(t('settings.scene.listSep')) })}</p>
              : null}
            {failure === 'failed' ? <p className="pm-input-invalid" role="status">{t('settings.checkupModel.failed')}</p> : null}
            {failure === 'unknown' ? <p className="pm-setting-note" role="status">{t('command.outcomeUnknown')}</p> : null}
            {choices !== undefined && choices.length === 0 ? <p className="pm-setting-hint">{t('settings.model.empty')}</p> : null}
          </>
        )
        : null}
    >
      <ModelPicker
        id={id}
        label={t(text.label)}
        followLabel={t(text.follow)}
        value={value}
        choices={choices === 'failed' ? undefined : choices}
        // 不知道存的是什么时置灰，本地有刚选的值也一样
        disabled={sessionId === undefined || isOff || !isKnown}
        onChange={onChange}
      />
    </SettingsSideItem>
  )
}

/**
 * 「怎么管 › 记忆梦境」的几项：入口落在「全部」的记忆梦境视图，带「全部」上的默认开关（读法同记忆页，读不到不写）；
 * 模型立即生效；改重要记忆前、重要记忆的类型（它的子项）、整理完的会话怎么留、每周用量上限、四个自动运行的门槛进草稿、随保存行一起存；本周用量只读，取体检视图。
 * 门槛里最常调的间隔天数不折叠，挨着节末的「更多运行条件」，四个门槛怎么配合写在它的「i」里；另三项收在「更多运行条件」里。
 * 按范围的开关在记忆页，这里不放。体检关了时入口以外都置灰、说明换成原因。
 * 重要记忆的类型只列当前场景的类型；生效的（focusTypesIn）里有、场景里没有的列在末尾、标「已不在当前场景」，可以取消。
 */
function DreamsItems({ id, saved, fields: f, counts, locked, offHint, choices, edit, onOpen }: {
  id: string
  /** 已存的字段：勾回到保存前的那份时撤回改动用（toggleFocusType）。 */
  saved: SettingsFields
  fields: SettingsFields
  /** 各类型的记忆条数：没存过时缺省里哪几类要列出来（focusTypesIn）。 */
  counts: MemoryCounts
  locked: boolean
  offHint: string | undefined
  choices: ModelChoices | 'failed' | undefined
  edit: (patch: Partial<SettingsFields>) => void
  onOpen: () => void
}) {
  const t = useT()
  const gateway = useGateway()
  const view = gateway.useView(gateway.useSession(undefined), 'checkups')
  // 「全部」上的梦境总况：默认开关和最近 7 天的用量都读它，读不全时两处都写读不到（同记忆页）
  const defaults = dreamsSetting(view.status === 'ready' ? view.data : undefined, ALL_SCOPE)
  const isOff = offHint !== undefined
  const pool = sceneTypes(f, f.template)
  const focusTypes = focusTypesIn(f, counts)
  const extras = focusTypes.filter(name => !pool.includes(name))
  const toggle = (name: string) => { edit({ dreamsFocusTypes: toggleFocusType(saved, f, name, counts) }) }
  const edited = editedFields(f, DREAMS_MORE)
  // 常驻一句，档位认不出时先说按哪档处理；两档各怎么做收进「i」
  const tierHint = isTier(f.dreamsTier)
    ? t('settings.dreamsTier.hint')
    : [<Fragment key="unknown">{t('settings.dreamsTier.unknown', { value: f.dreamsTier })}<br /></Fragment>, t('settings.dreamsTier.hint')]
  const tierInfo = (
    <InfoPopover label={t('settings.dreamsTier.infoLabel')}>
      <span>{t('settings.dreamsTier.gatekeep.hint')}</span>
      <span>{t('settings.dreamsTier.trust.hint')}</span>
      <span>{t('settings.dreamsTier.both')}</span>
    </InfoPopover>
  )
  const hasCap = f.dreamsWeeklyCap !== 0
  const capHint = defaults.kind === 'ready'
    ? t(hasCap ? 'settings.dreamsCap.hint' : 'settings.dreamsCap.hint.noCap', { a: formatNumber(defaults.overview.weekTokens) })
    : t(hasCap ? 'settings.dreamsCap.hint.unreadable' : 'settings.dreamsCap.hint.noCapUnreadable')
  const focusLabel = `${id}-dreams-focus`
  const sessionsLabel = `${id}-dreams-sessions`
  const check = (name: string, isExtra: boolean) => {
    const checkId = `${id}-dreams-focus-${name}`
    const label = typeLabel(t, name, { customTypes: f.customTypes })
    return (
      <div key={name} className="pm-scene-check">
        <input type="checkbox" id={checkId} checked={focusTypes.includes(name)} disabled={locked || isOff} onChange={() => { toggle(name) }} />
        <label className="pm-scene-check-label" htmlFor={checkId}>{isExtra ? t('settings.dreamsFocus.extra', { name: label }) : label}</label>
      </div>
    )
  }
  return (
    <>
      <SettingsSideItem
        label={t('settings.dreamsOpen.label')}
        hint={t(defaults.kind !== 'ready' ? 'settings.dreamsOpen.hint' : defaults.enabled ? 'settings.dreamsOpen.hint.on' : 'settings.dreamsOpen.hint.off')}
      >
        <SettingsHinted>
          {hintId => <button type="button" className="pm-link pm-settings-link" aria-describedby={hintId} onClick={onOpen}>{t('settings.dreamsOpen.link')}</button>}
        </SettingsHinted>
      </SettingsSideItem>
      <ModelSelectionItem id={`${id}-dreams-model`} selectionKey="dreams" choices={choices} offHint={offHint} />
      <SettingsSideItem label={t('settings.dreamsTier.label')} hint={offHint ?? tierHint} info={isOff ? undefined : tierInfo} disabled={isOff}>
        <SegmentedControl
          id={`${id}-dreams-tier`}
          label={t('settings.dreamsTier.label')}
          value={f.dreamsTier}
          options={DREAMS_TIERS.map(v => ({ value: v, label: t(`settings.dreamsTier.${v}`) }))}
          disabled={locked || isOff}
          onChange={(dreamsTier) => { edit({ dreamsTier }) }}
        />
      </SettingsSideItem>
      <SettingsItem label={t('settings.dreamsFocus.label')} labelId={focusLabel} hint={offHint ?? t('settings.dreamsFocus.hint')} disabled={isOff} sub>
        <SettingsHinted>
          {hintId => (
            <div className="pm-dreams-focus" role="group" aria-labelledby={focusLabel} aria-describedby={hintId}>
              {pool.map(name => check(name, false))}
              {extras.map(name => check(name, true))}
            </div>
          )}
        </SettingsHinted>
      </SettingsItem>
      <SettingsItem
        label={t('settings.dreamsSessions.label')}
        labelId={sessionsLabel}
        hint={offHint ?? t('settings.dreamsSessions.hint')}
        info={isOff ? undefined : aboutInfo(t, 'settings.dreamsSessions.label', [
          'settings.dreamsSessions.info.default', 'settings.dreamsSessions.info.taken', 'settings.dreamsSessions.info.when', 'settings.dreamsSessions.info.host',
        ])}
        disabled={isOff}
      >
        <SettingsHinted>
          {hintId => (
            <div role="radiogroup" aria-labelledby={sessionsLabel} aria-describedby={hintId}>
              {DREAM_SESSION_RETENTIONS.map((v) => {
                const optionId = `${sessionsLabel}-${v}`
                // 数字框嵌在整句里，前后两段从同一条文案拆；英文没有后一段
                const [lead, tail] = sessionsText(t, v, '|').split('|')
                return (
                  <div key={v} className="pm-scene-check pm-dreams-retention">
                    <input
                      type="radio" id={optionId} name={sessionsLabel} aria-label={sessionsText(t, v, f.dreamsKeep)}
                      checked={f.dreamsRetention === v} disabled={locked || isOff}
                      // 换到别的选项时数字用不上，填了一半的退回已存的，不挡保存
                      onChange={() => { edit({ dreamsRetention: v, dreamsKeep: saved.dreamsKeep }) }}
                    />
                    <label className="pm-scene-check-label" htmlFor={optionId}>{lead}</label>
                    {v === 'recent'
                      ? (
                        <>
                          <TextField
                            id={`${optionId}-count`} label={t('settings.dreamsSessions.count')} value={f.dreamsKeep} inputMode="numeric" disabled={locked || isOff}
                            // 直接改数字就是选这一项；超过上限停在上限
                            onChange={(text) => { edit({ dreamsRetention: 'recent', dreamsKeep: (parsePositiveInt(text) ?? 0) > DREAM_SESSIONS_KEPT_MAX ? String(DREAM_SESSIONS_KEPT_MAX) : text }) }}
                            error={parsePositiveInt(f.dreamsKeep) === undefined ? t('settings.budget.invalid') : undefined}
                          />
                          {tail ? <span className="pm-scene-check-label">{tail}</span> : null}
                        </>
                      )
                      : null}
                  </div>
                )
              })}
            </div>
          )}
        </SettingsHinted>
      </SettingsItem>
      <SettingsSideItem
        label={t('settings.dreamsCap.label')}
        labelId={`${id}-dreams-cap`}
        hint={offHint ?? capHint}
        info={isOff ? undefined : aboutInfo(t, 'settings.dreamsCap.label', ['settings.dreamsCap.info'])}
        disabled={isOff}
      >
        <Stepper
          labelledBy={`${id}-dreams-cap`}
          value={capText(t, f.dreamsWeeklyCap)}
          lessLabel={t('settings.dreamsCap.less')}
          moreLabel={t('settings.dreamsCap.more')}
          canLess={f.dreamsWeeklyCap > DREAMS_CAP_MIN}
          canMore={f.dreamsWeeklyCap < DREAMS_CAP_MAX}
          disabled={locked || isOff}
          onStep={(direction) => { edit({ dreamsWeeklyCap: stepDreamsCap(f.dreamsWeeklyCap, direction) }) }}
        />
      </SettingsSideItem>
      <StepItem id={id} field="dreamsIntervalDays" fields={f} locked={locked} offHint={offHint} edit={edit} />
      <SettingsMore label={t('settings.moreConditions.label')} description={t('settings.moreConditions.desc')} edited={edited.length}>
        {DREAMS_MORE.map(field => (
          <StepItem key={field} id={id} field={field} fields={f} isEdited={edited.includes(field)} locked={locked} offHint={offHint} edit={edit} />
        ))}
      </SettingsMore>
    </>
  )
}

/**
 * 实际路径来自视图（服务端解析过的绝对路径）；还没读到时显示配置里写的，都没有就提示开会话。
 * 有路径就能「在访达中显示」（其它平台写「在文件夹中显示」；openWorkspacePath 不要会话）。
 */
function MemoryRoot({ configured }: { configured: string }) {
  const t = useT()
  const gateway = useGateway()
  const library = gateway.useView(gateway.useSession(undefined), 'library')
  const [isRefused, setRefused] = useState(false)
  const hintId = useSettingsHintId()
  const path = library.status === 'ready' ? library.data.memoryRoot : configured
  if (path === '') return <span className="pm-setting-hint">{t('settings.root.unknown')}</span>
  return (
    <span className="pm-settings-root">
      <code className="pm-settings-path">{path}</code>
      <button type="button" className="pm-link pm-settings-link" aria-describedby={hintId} onClick={() => { void gateway.openPath(path, 'reveal').then((ok) => { setRefused(!ok) }) }}>
        {t(isMac() ? 'pending.unreadable.revealMac' : 'pending.unreadable.revealOther')}
      </button>
      {isRefused ? <span className="pm-setting-hint" role="status">{t('action.openFailed')}</span> : null}
    </span>
  )
}

/** 打开 GitHub 表单的两个链接，不是设置：不进草稿，配置只读时也能点。版本信息查到之前、查不到时链接照常可用。 */
function FeedbackItem() {
  const t = useT()
  const gateway = useGateway()
  const [environment, setEnvironment] = useState<HostEnvironment | undefined>(undefined)
  useEffect(() => { void gateway.readEnvironment().then(setEnvironment) }, [gateway])
  // 桌面版的界面里才有 dshDesktop；没有时不写是哪种界面
  const bugUrl = bugReportUrl({ pluginVersion: version, ...environment, isDesktop: 'dshDesktop' in window })
  return (
    <SettingsSideItem label={t('settings.feedback.label')} hint={t('settings.feedback.hint')}>
      <SettingsHinted>
        {hintId => (
          <span className="pm-settings-links">
            <a className="pm-link pm-settings-link" href={bugUrl} target="_blank" rel="noopener noreferrer" aria-describedby={hintId}>{t('settings.feedback.bug')}<ExternalIcon /></a>
            <a className="pm-link pm-settings-link" href={FEATURE_REQUEST_URL} target="_blank" rel="noopener noreferrer" aria-describedby={hintId}>{t('settings.feedback.feature')}<ExternalIcon /></a>
          </span>
        )}
      </SettingsHinted>
    </SettingsSideItem>
  )
}

export const settingsPageCss = `
.pm-settings { display: flex; flex-direction: column; gap: 32px; }
.pm-dreams-focus { display: grid; align-self: stretch; grid-template-columns: repeat(auto-fill, minmax(192px, 1fr)); gap: 0 16px; }
.pm-dreams-retention { flex-wrap: wrap; }
.pm-dreams-retention .pm-input { width: 56px; height: 28px; padding: 0 8px; text-align: center; }
.pm-setting--disabled .pm-dreams-retention .pm-scene-check-label { color: var(--pm-text-3); }
/* 填错的原因排到这一行下面，和选项的字对齐 */
.pm-dreams-retention .pm-input-invalid { order: 1; flex-basis: 100%; padding-left: 21px; }
.pm-setting-value { margin: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); }
.pm-settings-tabs { max-width: 560px; margin-bottom: 24px; }
/* 窄宽、英文放不下时折行，不撑出横向滚动：标签栏和卡里的分段控件都保持等宽格，字多的格折成两行，滑块跟着变高 */
.pm-settings-tabs .pm-tab { gap: 6px; height: auto; min-height: 34px; padding: 7px 12px; white-space: normal; text-align: center; }
.pm-settings .pm-segmented { max-width: 100%; grid-auto-columns: minmax(0, 1fr); }
.pm-settings .pm-segment { height: auto; min-height: 28px; padding: 4px 16px; white-space: normal; text-align: center; }
.pm-dirty-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--pm-text-2); }
.pm-setting-note { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-settings-note { margin: 16px 0 0; }
.pm-settings-records-note { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; margin: 16px 0 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
.pm-settings-changes { margin: 0; padding-left: 18px; font-size: 13px; line-height: 1.6; color: var(--pm-text); }
.pm-settings-effects { display: flex; flex-direction: column; gap: 6px; }
.pm-settings-effects p { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-settings-conflict { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 16px; }
.pm-settings-conflict p { flex: 1; min-width: 0; margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
.pm-settings-root { display: flex; align-self: stretch; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
.pm-settings-path {
  flex: 1 1 240px; min-width: 0;
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; line-height: 1.5;
  color: var(--pm-text-2); overflow-wrap: anywhere; user-select: text;
}
.pm-settings-root > .pm-setting-hint { flex-basis: 100%; }
/* 次文字色的只有跳转链接：状态卡「打开记忆页 ›」、「查看最近删除 ›」、「在访达中显示」、「反馈与建议」的两个外链这类；别的链接（卡片里的「恢复」、原位确认）照普通链接 */
.pm-settings .pm-settings-link { font-size: 13px; line-height: 1.5; color: var(--pm-text-2); white-space: nowrap; }
.pm-settings .pm-settings-link:hover { color: var(--pm-text); text-decoration: none; }
.pm-settings-links { display: flex; gap: 16px; }
.pm-settings-links svg { margin-left: 3px; }
`
