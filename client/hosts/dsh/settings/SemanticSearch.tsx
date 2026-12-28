/**
 * 设置页「怎么用 › 检索」里的语义检索：一行开关，下面一个灰底块，第一行是折叠行「接口和模型」：关着时置灰、点不开，开着时收着写模型和进度，点开往下展开：
 * 接口地址（行尾「检测本机 Ollama」）、模型、API key、向量维度、测试连接、向量化进度。
 * 开关、地址、模型、维度进草稿，随保存行一起存；开启和开着时换地址，保存确认框里带一段外发提醒（SemanticNotice），没换地址、改了维度时写要重算多少（DimensionsNotice）。
 * key 立即生效：经宿主凭据库写、删、读状态，值不回传、不经 `/memory` 命令。
 * 换地址时先清掉凭据文件里的 key，确认框会提醒用户同名环境变量仍会生效。
 * 检测本机 Ollama、测试连接只在点击时发；进度在打开设置页（已开着时）、保存之后、点刷新时各取一次。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  OLLAMA_BASE_URL, isLoopbackHost, parseEmbeddingUrl, type OllamaDetection, type SemanticFailure, type SemanticState, type SemanticTest,
} from '../../../../src/gui/contract.ts'
import { OWN_CHANNEL_ONLY, useGateway, type Credential, type HostCredentialState } from '../../../gateway.ts'
import { formatDayTime, formatNumber, useT, type Translate } from '../../../i18n.tsx'
import { Button } from '../../../ui/Button.tsx'
import { SettingsHinted, SettingsItem, SettingsMore, SettingsSwitchItem } from '../../../ui/Settings.tsx'
import { SEMANTIC_FIELDS, parseDimensions, semanticProblem, shownDimensions, type SemanticVector, type SettingsFields } from './config.ts'
import { Switch, TextField } from '../../../ui/controls.tsx'

/** 进度或规模：idle 还没取（关着时不取），failed 取不到（没有会话、命令失败）。 */
export type SemanticLoad = { status: 'idle' } | { status: 'loading' } | { status: 'failed' } | { status: 'ready'; data: SemanticState }

/**
 * 语义检索的进度和规模（semantic-state）。打开设置页时已开着才取一次；保存后、点刷新、确认框要估算时由调用方再取。
 * 换了会话从头来；isEnabled 是 undefined 表示配置还没读到，读到时已开着就补取一次；别的会话发出的查询晚回来不算数。
 * vector 是正在用的向量文件：重新读、这次读不到的时候沿用上次读到的，已存的那几项变过（换了文件）就没有，等下一次读到。
 */
export function useSemanticState(sessionId: string | undefined, isEnabled: boolean | undefined, readSaved: () => SettingsFields) {
  const gateway = useGateway()
  const [state, setState] = useState<SemanticLoad>({ status: 'idle' })
  const current = useRef<string | undefined>(sessionId)
  const readSource = () => JSON.stringify(SEMANTIC_FIELDS.map(key => readSaved()[key]))
  const [known, setKnown] = useState<{ source: string; vector: SemanticVector | undefined } | undefined>(undefined)
  // 在渲染时丢掉而不是只在取用时比：开关关了再开、模型换走又换回来，已存的值一样，文件却是新的
  if (known !== undefined && known.source !== readSource()) setKnown(undefined)
  const load = async (estimateDialogue?: boolean) => {
    const target = sessionId
    const source = readSource()
    if (target === undefined) { setState({ status: 'failed' }); return }
    setState({ status: 'loading' })
    const result = await gateway.execute(target, { cmd: 'semantic-state', estimateDialogue })
    if (current.current !== target) return
    setState(result.ok && result.semanticState !== undefined ? { status: 'ready', data: result.semanticState } : { status: 'failed' })
    if (result.ok && result.semanticState !== undefined) setKnown({ source, vector: result.semanticState.vector })
  }
  useEffect(() => {
    current.current = sessionId
    setState({ status: 'idle' })
    setKnown(undefined)
    if (sessionId !== undefined && isEnabled === true) void load()
    return () => { current.current = undefined }
  }, [gateway, sessionId, isEnabled === undefined])
  return { state, vector: known?.vector, load }
}

/** 地址是不是本机的服务（回环地址）。 */
const isLocal = (baseUrl: string) => {
  const url = parseEmbeddingUrl(baseUrl.trim())
  return url !== undefined && isLoopbackHost(url.hostname)
}

/** 失败原因的短说法（测试结果、进度里的上次失败共用）。 */
function failureText(t: Translate, failure: SemanticFailure): string {
  return t(`settings.semantic.failure.${failure.kind}`, { code: failure.code ?? '' })
}

/** 请求失败后会不会自动重试：key、模型不对时后台停下，等用户改好，其余后台自己会再试。 */
const retryText = (t: Translate, { kind }: SemanticFailure) => t(kind === 'auth' || kind === 'model' ? 'settings.semantic.retryStopped' : 'settings.semantic.retryAuto')

/** 折叠行收着时的红字：上次失败是什么情况、会不会自动重试。存不进本地库时写这一件事和后台停没停，怎么办点开再看。 */
function foldedFailure(t: Translate, failure: NonNullable<SemanticState['failure']>): string {
  if (failure.kind === 'store-write') return t(failure.isStopped ? 'settings.semantic.moreUnsavedStopped' : 'settings.semantic.moreUnsaved')
  return failure.kind === 'scan-timeout'
    ? t('settings.semantic.moreSlow')
    : t('settings.semantic.moreFailed', { reason: failureText(t, failure), retry: retryText(t, failure) })
}

/** 进度下面写的上次失败：比收着时多写时间，检索超时多写怎么办。暂停时什么时候再试由暂停那句说，这里不写（英文模板里剩的空格去掉）。 */
function progressFailure(t: Translate, failure: NonNullable<SemanticState['failure']>, isPaused: boolean, now: number): string {
  const time = formatDayTime(failure.at, now, t)
  if (failure.kind === 'store-write') return t(failure.isStopped ? 'settings.semantic.statusUnsavedStopped' : 'settings.semantic.statusUnsaved', { time })
  return failure.kind === 'scan-timeout'
    ? t('settings.semantic.statusSlow', { time })
    : t('settings.semantic.statusFailure', { time, reason: failureText(t, failure), retry: isPaused ? '' : retryText(t, failure) }).trimEnd()
}

/** 规模还没估算好、估算不出来时写的一句。 */
const noScaleText = (t: Translate, estimate: SemanticLoad) => t(estimate.status === 'failed' ? 'settings.semantic.confirmScaleFailed' : 'settings.semantic.confirmScaleLoading')

/**
 * 保存确认框里的外发提醒：发什么、发给谁（回环地址写「本机的这个服务」）、条数段数和估算 token、关闭或换接口会删掉向量。
 * 估算还在取时写一句在估算（调用方同时锁住保存），取不到时照写取不到。
 */
export function SemanticNotice({ baseUrl, estimate }: { baseUrl: string; estimate: SemanticLoad }) {
  const t = useT()
  const url = parseEmbeddingUrl(baseUrl.trim())
  const address = url?.host ?? baseUrl.trim()
  const scale = ((): string => {
    if (estimate.status === 'ready') {
      const { memories, segments, tokens } = estimate.data
      return segments === null
        ? t('settings.semantic.confirmScaleNoDialogue', { memories: formatNumber(memories.total), tokens: formatNumber(tokens) })
        : t('settings.semantic.confirmScale', { memories: formatNumber(memories.total), segments: formatNumber(segments.total), tokens: formatNumber(tokens) })
    }
    return noScaleText(t, estimate)
  })()
  return (
    <div className="pm-semantic-notice">
      <p>{t(isLocal(baseUrl) ? 'settings.semantic.confirmLocal' : 'settings.semantic.confirmRemote', { address })}</p>
      <p role="status">{scale}</p>
      <p>{t('settings.semantic.confirmDrop')}</p>
    </div>
  )
}

/**
 * 开着、没换接口、改了维度时确认框里的三句：旧向量删掉重算，要重新发多少、可能再收费（本机服务不收），重算期间怎么找。
 * 估算没回来、取不到时同 SemanticNotice。
 */
export function DimensionsNotice({ baseUrl, estimate }: { baseUrl: string; estimate: SemanticLoad }) {
  const t = useT()
  const scale = ((): string => {
    if (estimate.status !== 'ready') return noScaleText(t, estimate)
    const { memories, segments, tokens } = estimate.data
    const params = { memories: formatNumber(memories.total), tokens: formatNumber(tokens) }
    const isLocalUrl = isLocal(baseUrl)
    return segments === null
      ? t(isLocalUrl ? 'settings.semantic.dimensionsScaleLocalNoDialogue' : 'settings.semantic.dimensionsScaleNoDialogue', params)
      : t(isLocalUrl ? 'settings.semantic.dimensionsScaleLocal' : 'settings.semantic.dimensionsScale', { ...params, segments: formatNumber(segments.total) })
  })()
  return (
    <div className="pm-semantic-notice">
      <p>{t('settings.semantic.dimensionsEffect')}</p>
      <p role="status">{scale}</p>
      <p>{t('settings.semantic.dimensionsMeanwhile')}</p>
    </div>
  )
}

/** key 来自环境变量或 .env：这里清不掉，换地址后照样发给新地址。宿主的本地凭据库对任何引用名都报 writable，来源要看 source（file 才是凭据文件）。 */
export function isKeyFromEnv(key: HostCredentialState): boolean {
  return key.configured && (!key.writable || (key.source !== undefined && key.source !== 'file'))
}

/** 凭据文件里存着 key，能在这里清掉。 */
export function isKeyClearable(key: HostCredentialState): boolean {
  return key.configured && !isKeyFromEnv(key)
}

/** 地址改了（已保存的不为空）：旧 key 不能跟着发给新地址。 */
export function isReceiverChanged(saved: Pick<SettingsFields, 'semanticBaseUrl'>, draft: Pick<SettingsFields, 'semanticBaseUrl'>): boolean {
  const before = saved.semanticBaseUrl.trim()
  return before !== '' && draft.semanticBaseUrl.trim() !== before
}

type Phase<V> = { status: 'idle' } | { status: 'running' } | { status: 'error' } | { status: 'done'; value: V }

/** key 框的草稿：和地址、模型一起在整页保存时写入凭据库（照宿主网页搜索设置卡的做法）。isClearing：点了「清除」，保存时清掉已存的。 */
export interface KeyDraft { text: string; isClearing: boolean }
export const NO_KEY_DRAFT: KeyDraft = { text: '', isClearing: false }
export const isKeyDraftDirty = (draft: KeyDraft) => draft.text.trim() !== '' || draft.isClearing

/** 测试结果多一种：框里的 key 还没保存、插件通道又不通，这次没测（借会话执行会把 key 留在对话里）。 */
type TestPhase = Phase<SemanticTest> | { status: 'needSave' }

/**
 * 语义检索的开关和灰底块。开关、地址、模型、key 都是草稿，整页保存时一起写；检测、测试是立即动作；向量化进度只在已保存为开着时显示。
 * 开关关着时折叠行置灰、点不开，里面的项不放进页面；只有地址、维度不合要求（这时不让保存）或 isHeldOpen 时照常展开，免得把原因藏住。地址空着不算报错，由保存行写还没填。
 * lockedReason 有值时配置改不了（只读或正在保存），草稿项置灰、key 不能写，按钮悬停写这个原因。
 */
export function SemanticItems({ id, fields: f, saved, edit, onToggle, isHeldOpen, onHoldOpen, lockedReason, sessionId, credential, keyDraft, onKeyDraft, keyFailure, progress, vector, onRefresh, isKeyNotCleared, now }: {
  id: string
  fields: SettingsFields
  saved: SettingsFields
  edit: (patch: Partial<SettingsFields>) => void
  /** 拨开关。 */
  onToggle: (isOn: boolean) => void
  /** 上一次保存 key 没写成、没清掉，或关着时在块里改过地址、模型、维度：关着也展开。 */
  isHeldOpen: boolean
  /** 开关关着时在块里改了地址、模型、维度：刚改对，块也不收起。 */
  onHoldOpen: () => void
  lockedReason: string | undefined
  /** undefined = 没有会话，检测、测试、进度都做不了。 */
  sessionId: string | undefined
  credential: Credential
  keyDraft: KeyDraft
  onKeyDraft: (draft: KeyDraft) => void
  /** 上一次保存时写 key 或清 key 没成。 */
  keyFailure: 'save' | 'clear' | undefined
  progress: SemanticLoad
  /** 正在用的向量文件；还没读到过时没有。 */
  vector: SemanticVector | undefined
  onRefresh: () => void
  /** 上一次保存时旧 key 没清掉，这次没存。 */
  isKeyNotCleared: boolean
  now: number
}) {
  const t = useT()
  const gateway = useGateway()
  const [ollama, setOllama] = useState<Phase<OllamaDetection>>({ status: 'idle' })
  const [test, setTest] = useState<TestPhase>({ status: 'idle' })
  const draftKey = keyDraft.text.trim()
  const originalDimensions = shownDimensions(saved, f, vector)
  const dimensionsText = f.semanticDimensions ?? originalDimensions
  const dimensions = parseDimensions(dimensionsText)
  const isDimensionsInvalid = dimensions === undefined
  // 测试结果跟着测的那组地址、模型、维度和框里的 key：改了就清掉，还没回来的那次作废
  const testRun = useRef(0)
  useEffect(() => { testRun.current += 1; setTest({ status: 'idle' }) }, [f.semanticBaseUrl, f.semanticModel, dimensions, draftKey])
  const locked = lockedReason !== undefined
  const problem = semanticProblem(f)
  const isUrlInvalid = problem === 'baseUrl' && f.semanticBaseUrl.trim() !== ''
  // 存着的维度、接口没照它给：只在草稿没动这几项时写，动了就要换文件重算
  const ignored = vector !== undefined && SEMANTIC_FIELDS.every(key => f[key] === saved[key]) && dimensions !== undefined && dimensions !== 0 && dimensions !== vector.dimensions
    ? { asked: formatNumber(dimensions), n: formatNumber(vector.dimensions) }
    : undefined
  const labelId = `${id}-semantic-label`
  const editInBlock = (patch: Partial<SettingsFields>) => { if (!f.semanticEnabled) onHoldOpen(); edit(patch) }
  const isChangingReceiver = isReceiverChanged(saved, f)
  const isShown = f.semanticEnabled || isUrlInvalid || isDimensionsInvalid || isHeldOpen
  // 里面有要填、要看的就展开：刚打开开关、有一项不能存、key 没存上或没清掉、关着还留着这一块。展开状态记在这里，关掉再打开也不收起
  const openReasons = [f.semanticEnabled && !saved.semanticEnabled, problem !== undefined, keyFailure !== undefined || isKeyNotCleared, isShown && !f.semanticEnabled]
  const [isOpen, setOpen] = useState(false)
  useLayoutEffect(() => { if (openReasons.some(Boolean)) setOpen(true) }, openReasons)
  const modelText = f.semanticModel.trim() !== '' ? f.semanticModel.trim() : t(isShown ? 'settings.semantic.moreUnset' : 'settings.semantic.moreItems')
  // 关着时上次读到的进度不是现在的
  const ready = saved.semanticEnabled && progress.status === 'ready' ? progress.data : undefined
  const noSession = sessionId === undefined ? t('settings.semantic.noSession') : undefined

  const detect = async () => {
    if (sessionId === undefined) return
    setOllama({ status: 'running' })
    const result = await gateway.execute(sessionId, { cmd: 'semantic-ollama' })
    setOllama(result.ok && result.ollama !== undefined ? { status: 'done', value: result.ollama } : { status: 'error' })
  }
  const runTest = async () => {
    if (sessionId === undefined) return
    const run = ++testRun.current
    setTest({ status: 'running' })
    const result = await gateway.execute(sessionId, { cmd: 'semantic-test', baseUrl: f.semanticBaseUrl.trim(), model: f.semanticModel.trim(), ...(dimensions === undefined || dimensions === 0 ? {} : { dimensions }), ...(draftKey === '' ? {} : { apiKey: draftKey }) })
    if (run !== testRun.current) return
    if (!result.ok && result.detail?.startsWith(OWN_CHANNEL_ONLY) === true) { setTest({ status: 'needSave' }); return }
    setTest(result.ok && result.semanticTest !== undefined ? { status: 'done', value: result.semanticTest } : { status: 'error' })
  }

  const key = credential.state
  const keyLine = key === undefined
    ? t('settings.semantic.keyUnknown')
    : isKeyFromEnv(key) ? t('settings.semantic.keyFromEnv', { ref: saved.semanticApiKeyRef }) : t(key.configured ? 'settings.semantic.keySet' : 'settings.semantic.keyUnset')
  const canWriteKey = key?.writable === true && !locked
  const testBlocked = noSession ?? (parseEmbeddingUrl(f.semanticBaseUrl.trim()) === undefined || f.semanticModel.trim() === '' ? t('settings.semantic.testNeedInput') : isDimensionsInvalid ? t('settings.semantic.dimensionsInvalid') : undefined)

  return (
    <>
      <SettingsSwitchItem label={t('settings.semantic.enabled')} labelId={labelId} htmlFor={`${id}-semantic-enabled`} hint={t('settings.semantic.enabledHint')}>
        <Switch id={`${id}-semantic-enabled`} checked={f.semanticEnabled} disabled={locked} onChange={onToggle} />
      </SettingsSwitchItem>
      <div className="pm-semantic-sub">
        <SettingsMore
          label={t('settings.semantic.more')}
          description={ready === undefined || ready.failure !== undefined ? modelText : `${modelText} · ${foldedProgress(t, ready)}`}
          openDescription={modelText}
          problem={ready?.failure === undefined ? undefined : foldedFailure(t, ready.failure)}
          edited={0}
          isOpen={isShown && isOpen}
          disabled={!isShown}
          onOpenChange={setOpen}
        >
          {isShown
            ? (
              <div role="group" aria-labelledby={labelId}>
                <SettingsItem
                  label={t('settings.semantic.baseUrl')}
                  htmlFor={`${id}-semantic-url`}
                  hint={t('settings.semantic.baseUrlHint')}
                  action={(
                    <SettingsHinted>
                      {hintId => (
                        <Button size="sm" aria-describedby={hintId} unavailable={noSession ?? (ollama.status === 'running' ? t('settings.semantic.ollama.detecting') : undefined)} onClick={() => { void detect() }}>
                          {t('settings.semantic.ollama.detect')}
                        </Button>
                      )}
                    </SettingsHinted>
                  )}
                >
                  <TextField
                    id={`${id}-semantic-url`}
                    value={f.semanticBaseUrl}
                    disabled={locked}
                    onChange={(semanticBaseUrl) => { editInBlock({ semanticBaseUrl }) }}
                    error={isUrlInvalid ? t('settings.semantic.baseUrlInvalid') : undefined}
                  />
                  <OllamaResult phase={ollama} lockedReason={lockedReason} onUse={(model) => { editInBlock({ semanticBaseUrl: OLLAMA_BASE_URL, semanticModel: model }) }} />
                </SettingsItem>
                <SettingsItem label={t('settings.semantic.model')} htmlFor={`${id}-semantic-model`}>
                  <TextField
                    id={`${id}-semantic-model`}
                    value={f.semanticModel}
                    disabled={locked}
                    onChange={(semanticModel) => { editInBlock({ semanticModel }) }}
                    error={problem === 'model' ? t('settings.semantic.modelRequired') : undefined}
                    hint={t('settings.semantic.modelHint')}
                  />
                </SettingsItem>
                <SettingsItem
                  label={t('settings.semantic.key')}
                  htmlFor={`${id}-semantic-key`}
                  hint={t('settings.semantic.keyHint')}
                  action={key !== undefined && isKeyClearable(key) && !isChangingReceiver
                    ? (
                      <SettingsHinted>
                        {hintId => (
                          <Button size="sm" variant="ghost" aria-describedby={hintId} unavailable={lockedReason} onClick={() => { onKeyDraft(keyDraft.isClearing ? NO_KEY_DRAFT : { text: '', isClearing: true }) }}>
                            {t(keyDraft.isClearing ? 'settings.semantic.keyClearUndo' : 'settings.semantic.keyClear')}
                          </Button>
                        )}
                      </SettingsHinted>
                    )
                    : undefined}
                >
                  <p className="pm-store-line" role="status"><span>{t('settings.records.statusPrefix')}</span><span className="pm-store-title">{keyLine}</span></p>
                  <TextField id={`${id}-semantic-key`} value={keyDraft.text} isSecret label={t('settings.semantic.keyAria')} disabled={!canWriteKey} onChange={(text) => { onKeyDraft({ text, isClearing: false }) }} />
                  {keyDraft.isClearing ? <p className="pm-setting-note" role="status">{t('settings.semantic.keyClearStaged')}</p> : null}
                  {isChangingReceiver && key?.configured === true && isKeyClearable(key) ? <p className="pm-setting-note" role="status">{t('settings.semantic.keyUrlChanged')}</p> : null}
                  {keyFailure === 'save' ? <p className="pm-input-invalid" role="status">{t('settings.semantic.keySaveFailed')}</p> : null}
                  {keyFailure === 'clear' ? <p className="pm-input-invalid" role="status">{t('settings.semantic.keyClearFailed')}</p> : null}
                  {isKeyNotCleared ? <p className="pm-input-invalid" role="status">{t('settings.semantic.keyNotCleared')}</p> : null}
                </SettingsItem>
                <SettingsItem label={t('settings.semantic.dimensions')} htmlFor={`${id}-semantic-dimensions`}>
                  <TextField
                    id={`${id}-semantic-dimensions`}
                    value={dimensionsText}
                    inputMode="numeric"
                    disabled={locked}
                    // 改回框里原来的内容就回到没改的样子：留着这份草稿，之后旧文件的维度不再算数时会变成一项改动
                    onChange={(text) => { editInBlock({ semanticDimensions: parseDimensions(text) === parseDimensions(originalDimensions) ? saved.semanticDimensions : text }) }}
                    error={isDimensionsInvalid ? t('settings.semantic.dimensionsInvalid') : undefined}
                    hint={t('settings.semantic.dimensionsHint')}
                  />
                  {ignored !== undefined ? <p className="pm-setting-note" role="status">{t('settings.semantic.dimensionsIgnored', ignored)}</p> : null}
                </SettingsItem>
                <SettingsItem
                  label={t('settings.semantic.test')}
                  hint={t('settings.semantic.testHint')}
                  action={(
                    <SettingsHinted>
                      {hintId => (
                        <Button size="sm" aria-describedby={hintId} unavailable={testBlocked ?? (test.status === 'running' ? t('settings.semantic.testRunning') : undefined)} onClick={() => { void runTest() }}>
                          {t('settings.semantic.testRun')}
                        </Button>
                      )}
                    </SettingsHinted>
                  )}
                >
                  <TestResult phase={test} asked={dimensions} isKeyWithheld={isChangingReceiver && key?.configured === true && draftKey === ''} />
                </SettingsItem>
                {saved.semanticEnabled
                  ? (
                    <SettingsItem
                      label={t('settings.semantic.status')}
                      action={<Button size="sm" variant="ghost" unavailable={noSession ?? (progress.status === 'loading' ? t('settings.semantic.statusLoading') : undefined)} onClick={onRefresh}>{t('settings.semantic.statusRefresh')}</Button>}
                    >
                      <ProgressLine progress={progress} noSession={noSession} now={now} />
                    </SettingsItem>
                  )
                  : null}
              </div>
            )
            : null}
        </SettingsMore>
      </div>
    </>
  )
}

/** 折叠行收着时的进度：记忆算了几条，收录原话时再写原话算了几段。 */
function foldedProgress(t: Translate, { memories, segments }: SemanticState): string {
  const counts = ({ embedded, total }: { embedded: number; total: number }) => ({ embedded: formatNumber(embedded), total: formatNumber(total) })
  return [
    t('settings.semantic.moreMemories', counts(memories)),
    ...(segments !== null ? [t('settings.semantic.moreSegments', counts(segments))] : []),
  ].join(t('settings.semantic.statusSep'))
}

function OllamaResult({ phase, lockedReason, onUse }: { phase: Phase<OllamaDetection>; lockedReason: string | undefined; onUse: (model: string) => void }) {
  const t = useT()
  if (phase.status === 'idle') return null
  if (phase.status === 'running') return <p className="pm-setting-note" role="status">{t('settings.semantic.ollama.detecting')}</p>
  if (phase.status === 'error') return <p className="pm-input-invalid" role="status">{t('settings.semantic.ollama.failed')}</p>
  const found = phase.value
  if (!found.found) return <p className="pm-setting-note" role="status">{t('settings.semantic.ollama.none')}</p>
  return (
    <div className="pm-semantic-ollama" role="status">
      <p>{found.models.length === 0 ? t('settings.semantic.ollama.empty') : t('settings.semantic.ollama.found', { models: found.models.join(t('settings.semantic.statusSep')) })}</p>
      {found.suggested.length > 0
        ? (
          <>
            <p>{t('settings.semantic.ollama.suggest')}</p>
            <ul>
              {found.suggested.map(model => (
                <li key={model}>
                  <code>{model}</code>
                  <SettingsHinted>
                    {hintId => (
                      <Button size="sm" aria-label={t('settings.semantic.ollama.useAria', { model })} aria-describedby={hintId} unavailable={lockedReason} onClick={() => { onUse(model) }}>
                        {t('settings.semantic.ollama.use')}
                      </Button>
                    )}
                  </SettingsHinted>
                </li>
              ))}
            </ul>
          </>
        )
        : found.models.length > 0 ? <p>{t('settings.semantic.ollama.noSuggestion')}</p> : null}
    </div>
  )
}

/** @param asked 测的时候框里的维度，0 是没填；改了维度结果就清掉，所以和结果总是同一次的。 */
function TestResult({ phase, asked, isKeyWithheld }: { phase: TestPhase; asked: number | undefined; isKeyWithheld: boolean }) {
  const t = useT()
  const note = isKeyWithheld ? <p className="pm-setting-note">{t('settings.semantic.testNoKey')}</p> : null
  if (phase.status === 'idle') return note
  if (phase.status === 'needSave') return <p className="pm-setting-note" role="status">{t('settings.semantic.testNeedSave')}</p>
  if (phase.status === 'running') return <><p className="pm-setting-note" role="status">{t('settings.semantic.testRunning')}</p>{note}</>
  if (phase.status === 'error') return <><p className="pm-input-invalid" role="status">{t('settings.semantic.testError')}</p>{note}</>
  const result = phase.value
  return (
    <>
      {result.status !== 'ok'
        ? <p className="pm-input-invalid" role="status">{t('settings.semantic.testFailed', { reason: failureText(t, result.failure) })}</p>
        : asked === undefined || asked === 0 || asked === result.dimensions
          ? <p className="pm-setting-value" role="status">{t('settings.semantic.testOk', { n: formatNumber(result.dimensions) })}</p>
          : (
            <p className="pm-input-invalid" role="status">
              {result.rejectedCode !== undefined
                ? t('settings.semantic.testDimensionsRejected', { asked: formatNumber(asked), code: result.rejectedCode, n: formatNumber(result.dimensions) })
                : t('settings.semantic.testDimensionsIgnored', { asked: formatNumber(asked), n: formatNumber(result.dimensions) })}
            </p>
          )}
      {note}
    </>
  )
}

function ProgressLine({ progress, noSession, now }: { progress: SemanticLoad; noSession: string | undefined; now: number }) {
  const t = useT()
  if (noSession !== undefined) return <p className="pm-setting-note" role="status">{noSession}</p>
  if (progress.status !== 'ready') {
    const text = t(progress.status === 'failed' ? 'settings.semantic.statusFailed' : 'settings.semantic.statusLoading')
    return <p className="pm-store-line" role="status"><span className="pm-store-title">{text}</span></p>
  }
  const { memories, segments, skipped, failure, isPaused } = progress.data
  const parts = [
    t('settings.semantic.statusMemories', { embedded: formatNumber(memories.embedded), total: formatNumber(memories.total) }),
    ...(segments !== null ? [t('settings.semantic.statusSegments', { embedded: formatNumber(segments.embedded), total: formatNumber(segments.total) })] : []),
    ...(skipped > 0 ? [t('settings.semantic.statusSkipped', { n: formatNumber(skipped) })] : []),
  ]
  return (
    <div className="pm-semantic-progress" role="status">
      <p>{parts.join(t('settings.semantic.statusSep')) + t('settings.semantic.statusEnd')}</p>
      {failure !== undefined ? <p className="pm-setting-note">{progressFailure(t, failure, isPaused, now)}</p> : null}
      {isPaused ? <p className="pm-setting-note">{t('settings.semantic.statusPaused')}</p> : null}
    </div>
  )
}

export const semanticSearchCss = `
/* 灰底块紧跟在开关下面，折叠行就是它的第一行：不画分隔线，看得出属于语义检索。两侧各伸出 10px，里面的字仍和上面各项对齐，不缩进 */
.pm-semantic-sub { margin: -4px -10px 6px; padding: 0 10px; border-radius: var(--dsw-radius-md, 12px); background: var(--pm-bg-block); }
.pm-semantic-sub .pm-more { padding: 12px 0; }
.pm-semantic-ollama, .pm-semantic-progress, .pm-semantic-notice { display: flex; flex-direction: column; gap: 4px; align-self: stretch; }
.pm-semantic-ollama p, .pm-semantic-progress p { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
.pm-semantic-progress p:first-child { font-size: 13px; }
.pm-semantic-ollama ul { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; }
.pm-semantic-ollama li { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
.pm-semantic-ollama code { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); overflow-wrap: anywhere; }
.pm-semantic-notice p { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
`
