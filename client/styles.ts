/**
 * 记忆页在公共样式（`PM_STYLES`）之外带的样式，宿主各插槽的由壳另登记一张表。每份样式常量只写自己模块的规则，在这里按登记顺序拼一次。
 * 所有插槽根的 `<style>` 同处一个文档，类名是全局的；撞名测试按这两张表认模块，新加的样式常量要登记进来。
 */
import { checkupPageCss } from './checkup/CheckupPage.tsx'
import { resultLinesCss } from './checkup/ResultLines.tsx'
import { settingRowCss } from './checkup/SettingRow.tsx'
import { autoCheckupCss } from './checkup/AutoCheckup.tsx'
import { runCheckupCss } from './checkup/RunCheckup.tsx'
import { overviewCss } from './ui/Overview.tsx'
import { pickListCss } from './ui/PickList.tsx'
import { moduleCss } from './ui/Module.tsx'
import { summaryCardCss } from './ui/SummaryCard.tsx'
import { scopeMenuCss } from './checkup/ScopeMenu.tsx'
import { confirmCss } from './command/confirm.tsx'
import { deletedTabCss } from './deleted/DeletedTab.tsx'
import { dreamsControlsCss } from './dreams/DreamsControls.tsx'
import { reviewSessionsCss } from './dreams/ReviewSessions.tsx'
import { runReportCss } from './dreams/RunReport.tsx'
import { batchEditCss } from './library/batch-edit.tsx'
import { groupsCss } from './library/groups.tsx'
import { libraryTabCss } from './library/LibraryTab.tsx'
import { topicsCss } from './library/topics.tsx'
import { timelineCss } from './library/timeline.tsx'
import { topicGraphCss } from './library/TopicGraph.tsx'
import { memoryDetailCss } from './library/MemoryDetail.tsx'
import { recentActionsCss } from './library/RecentActions.tsx'
import { relationGraphCss } from './library/RelationGraph.tsx'
import { sharedTabCss } from './library/shared.tsx'
import { linkWorkspaceCss } from './LinkWorkspace.tsx'
import { memoryPageCss } from './MemoryPage.tsx'
import { projectNameCss } from './project-name.tsx'
import { decisionBlockCss } from './pending/DecisionBlock.tsx'
import { dreamDraftCss } from './pending/dream-draft.tsx'
import { editCss } from './pending/edit.tsx'
import { editModesCss } from './pending/edit-modes.tsx'
import { globalDefaultCss } from './pending/global-default.tsx'
import { modelEditCss } from './pending/model-edit.tsx'
import { moveCss } from './pending/move.tsx'
import { pendingCss } from './pending/PendingTab.tsx'
import { proposalCss } from './pending/proposal.tsx'
import { ruleEditCss } from './pending/rule-edit.tsx'
import { suggestionCss } from './pending/suggestion.tsx'
import { unifiedCss } from './pending/unified.tsx'
import { controlsCss } from './ui/controls.tsx'
import { dismissButtonCss } from './ui/DismissButton.tsx'
import { disclosureRowCss } from './ui/DisclosureRow.tsx'

export const SLOT_STYLES = {
  page: {
    dismissButtonCss, disclosureRowCss, memoryPageCss, projectNameCss, linkWorkspaceCss, overviewCss, scopeMenuCss, runCheckupCss, autoCheckupCss, settingRowCss, moduleCss, summaryCardCss, checkupPageCss, resultLinesCss, decisionBlockCss, confirmCss, sharedTabCss, groupsCss, libraryTabCss, topicsCss, memoryDetailCss, recentActionsCss, relationGraphCss, topicGraphCss, timelineCss, controlsCss, batchEditCss,
    deletedTabCss, dreamDraftCss, editCss, editModesCss, globalDefaultCss, modelEditCss, moveCss, pendingCss, pickListCss, proposalCss, suggestionCss, unifiedCss, ruleEditCss,
    dreamsControlsCss, runReportCss, reviewSessionsCss,
  },
}

export const slotCss = (slot: keyof typeof SLOT_STYLES) => Object.values(SLOT_STYLES[slot]).join('')
