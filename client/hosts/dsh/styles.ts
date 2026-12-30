/**
 * 右侧栏、对话、梦境的提交卡、设置、输入框这几个插槽根在公共样式（`PM_STYLES`）之外带的样式，写法同 client/styles.ts 的登记表：
 * 每份样式常量按插槽各拼一次，新加的要登记进来，撞名测试两张表一起查。
 */
import { modelChangeCss } from './chat/model-change.tsx'
import { dreamSubmitCardCss } from './chat/DreamSubmitCard.tsx'
import { savedMemoriesCardCss } from './chat/SavedMemoriesCard.tsx'
import { confirmCss } from '../../command/confirm.tsx'
import { memoryButtonCss } from './composer/MemoryButton.tsx'
import { dialogueRecordsCss } from './settings/DialogueRecords.tsx'
import { modelPickerCss } from './settings/ModelPicker.tsx'
import { scenesCss } from './settings/Scenes.tsx'
import { semanticSearchCss } from './settings/SemanticSearch.tsx'
import { settingsPageCss } from './settings/SettingsPage.tsx'
import { sidebarTabCss } from './sidebar/SidebarTab.tsx'
import { runReportCss } from '../../dreams/RunReport.tsx'
import { sharedTabCss } from '../../library/shared.tsx'
import { modelEditCss } from '../../pending/model-edit.tsx'
import { controlsCss } from '../../ui/controls.tsx'
import { disclosureRowCss } from '../../ui/DisclosureRow.tsx'
import { healthBannerCss } from '../../ui/HealthBanner.tsx'
import { moduleCss } from '../../ui/Module.tsx'
import { settingsCss } from '../../ui/Settings.tsx'

export const HOST_SLOT_STYLES = {
  sidebar: { confirmCss, modelChangeCss, sidebarTabCss },
  chat: { confirmCss, modelChangeCss, savedMemoriesCardCss },
  dreamSubmit: { confirmCss, controlsCss, disclosureRowCss, moduleCss, modelEditCss, sharedTabCss, runReportCss, savedMemoriesCardCss, dreamSubmitCardCss },
  settings: { settingsCss, healthBannerCss, controlsCss, modelPickerCss, scenesCss, settingsPageCss, dialogueRecordsCss, semanticSearchCss },
  composer: { memoryButtonCss },
}

export const hostSlotCss = (slot: keyof typeof HOST_SLOT_STYLES) => Object.values(HOST_SLOT_STYLES[slot]).join('')
