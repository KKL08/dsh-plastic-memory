/**
 * 提示词：写查询、答题和判分。答题和判分的模板取自 LongMemEval（https://github.com/xiaowu0162/LongMemEval，MIT），
 * 答题用官方逐步推理版，末尾加一句信息不足时直说；判分用官方分题型模板，原文不改。
 */
import { createSearchTool } from '../../../../src/tools/search-tool.ts'
import type { SearchToolDeps } from '../../../../src/tools/search.ts'
import { buildTypeRegistry } from '../../../../src/type-registry.ts'
import type { ChatRequest, ChatTool } from './clients.ts'

/** 照 Python 的 str.format 依次填入 `{}`；填进去的文字里有花括号也不再替换。 */
export function fill(template: string, values: readonly string[]): string {
  return template.split('{}').map((part, i) => i < values.length ? part + values[i] : part).join('')
}

/** memory_search 的工具说明和参数，原样取自插件；类型表和建库时一致。 */
export function memorySearchTool(): ChatTool {
  const tool = createSearchTool({ registry: buildTypeRegistry({ template: 'coding', customTypes: {} }) } as unknown as SearchToolDeps)
  return { name: tool.name, description: tool.description, parameters: tool.parameters }
}

/** 写查询：系统提示交代过往对话可以用 memory_search 查，问题日期当作今天；问题原文是用户这一轮的话。 */
export function queryRequest(question: string, questionDate: string): ChatRequest {
  const system = [
    'You are the assistant in a long-running conversation with this user. Your past conversations with the user are stored, and the memory_search tool searches them.',
    `The current date is ${questionDate}.`,
    'Look up what you need with memory_search before you answer the user.',
  ].join('\n')
  return { messages: [{ role: 'system', content: system }, { role: 'user', content: question }], tools: [memorySearchTool()] }
}

const ABSTENTION_SENTENCE = 'If the retrieved sessions do not contain the information needed to answer, say so explicitly (for example: "The information is not available in the retrieved sessions; I don\'t know.") instead of guessing.'
const STEPWISE_TEMPLATE = `I will give you several history chats between you and a user. Please answer the question based on the relevant chat history. Answer the question step by step: first extract all the relevant information, and then reason over the information to get the answer. ${ABSTENTION_SENTENCE}\n\n\nHistory Chats:\n\n{}\n\nCurrent Date: {}\nQuestion: {}\nAnswer (step by step):`

/** 答题提示：检索结果当作历史对话，再给问题日期和问题。 */
export const answerPrompt = (history: string, questionDate: string, question: string) => fill(STEPWISE_TEMPLATE, [history, questionDate, question])

const GENERAL_TEMPLATE = "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only."
const TEMPORAL_TEMPLATE = "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only."
const UPDATE_TEMPLATE = "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only."
const PREFERENCE_TEMPLATE = "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: {}\n\nRubric: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only."
const ABSTENTION_TEMPLATE = "I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: {}\n\nExplanation: {}\n\nModel Response: {}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only."

const TEMPLATE_BY_TYPE: Record<string, string> = {
  'single-session-user': GENERAL_TEMPLATE, 'single-session-assistant': GENERAL_TEMPLATE, 'multi-session': GENERAL_TEMPLATE,
  'temporal-reasoning': TEMPORAL_TEMPLATE, 'knowledge-update': UPDATE_TEMPLATE, 'single-session-preference': PREFERENCE_TEMPLATE,
}

/** 一道题的判分提示：拒答题用拒答模板，其余按题型。 */
export function judgePrompt(input: { questionType: string; question: string; answer: string | number; response: string; isAbstention: boolean }): string {
  const template = input.isAbstention ? ABSTENTION_TEMPLATE : TEMPLATE_BY_TYPE[input.questionType]
  if (template === undefined) throw new Error(`没有这个题型的判分模板：${input.questionType}`)
  return fill(template, [input.question, String(input.answer), input.response])
}

/** 照官方规则：回复小写后含 yes 就判对。 */
export const judgeLabel = (reply: string) => reply.toLowerCase().includes('yes')
