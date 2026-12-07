export const GITLAB_ISSUE_RULE_VERSION = 'gitlab-issue-triage/v1'
export const GITLAB_ISSUE_TYPES = ['bug', 'feature', 'question', 'support'] as const
export type GitLabIssueType = (typeof GITLAB_ISSUE_TYPES)[number]

type Requirement = string | { any: readonly string[] } | { field: string; when: string }
type Stage = {
  id: string
  requires: readonly Requirement[]
  confirmation?: true
}
type TemplateSection = readonly [heading: string, prompt: string]

type IssueRules = {
  filename: string
  sections: readonly TemplateSection[]
  fields: Readonly<Record<string, string>>
  conditions: Readonly<Record<string, string>>
  ask: Readonly<Record<string, string>>
  stages: readonly Stage[]
  routeAt: string
}

export const GITLAB_ISSUE_RULES: Readonly<Record<GitLabIssueType, IssueRules>> = {
  bug: {
    filename: 'Bug Report.md',
    sections: [
      ['当前问题', '哪个功能或入口出现问题？实际发生了什么？'],
      ['预期行为', '按已知规则、产品文档或正常版本，这里应该发生什么？'],
      [
        '复现路径',
        '写明入口、前置条件、操作步骤和出错位置。暂时无法复现时，提供可查询的请求 ID，或带时区的时间窗和诊断线索。'
      ],
      ['受影响的版本与环境', '填写相关版本、构建号、客户端、系统或部署环境。'],
      ['相关证据', '可附脱敏日志、截图、录屏或样例，并说明对应哪次操作。'],
      ['影响与绕过方式', '按已知情况填写影响、发生频率、绕过方法和最近正常版本。'],
      ['修复与验证记录', '处理团队填写修复版本或 MR，以及原场景或等价场景的验证证据。']
    ],
    fields: {
      affectedSurface: '受影响的功能、入口或操作',
      actualBehavior: '实际异常',
      expectedBehavior: '可明确陈述的预期行为',
      affectedContext: '足以定位的版本、构建或相关运行环境',
      reproductionSteps: '可执行的复现步骤，包含触发条件与操作',
      correlationId: '有效且与该异常相关的请求标识',
      diagnosticWindow: '带时区的时间或时间窗，以及可定位的诊断线索',
      fixReference: '修复版本或 MR',
      fixVerification: '对原复现条件或已确认等价条件的实际验证'
    },
    conditions: {},
    ask: {
      affectedSurface: '请说明出现问题的功能或入口。',
      actualBehavior: '请描述实际发生的异常。',
      expectedBehavior: '请补充预期行为及已知依据。',
      affectedContext: '请补充受影响版本或相关环境。',
      reproductionSteps: '请提供操作步骤、可查询的请求 ID，或带时区的发生时间和诊断线索。'
    },
    stages: [
      { id: 'triage_ready', requires: ['affectedSurface', 'actualBehavior'] },
      {
        id: 'investigation_ready',
        requires: [
          'expectedBehavior',
          'affectedContext',
          { any: ['reproductionSteps', 'correlationId', 'diagnosticWindow'] }
        ]
      },
      { id: 'fix_verified', requires: ['fixReference', 'fixVerification'], confirmation: true }
    ],
    routeAt: 'investigation_ready'
  },
  feature: {
    filename: 'Feature Request.md',
    sections: [
      ['用户、场景与当前问题', '谁在什么场景下想做什么？目前怎么做，有什么困难？'],
      ['期望结果', '用户应该能达成什么可观察的结果？'],
      ['影响与现有替代方案', '按已知情况描述影响对象、频率及替代办法。'],
      ['本次需求边界', '产品和研发确认本次覆盖和排除的用户、入口及场景。'],
      ['正常流程与关键异常', '描述主流程及适用的权限、重复操作、失败、取消或历史数据行为。'],
      ['验收标准', '逐条填写前置条件、触发动作和可观察结果。'],
      ['相关材料与待确认问题', '可附原型、反馈、关联 Issue 和待决定事项。'],
      ['交付与验收记录', '验收负责人将结果和证据关联到每条已确认标准。']
    ],
    fields: {
      actor: '受影响的用户角色',
      useCase: '具体的使用场景',
      problem: '当前问题及其影响',
      desiredOutcome: '用户可观察的期望结果',
      scope: '本次纳入及明确排除的范围',
      mainFlow: '主要操作流程',
      edgeBehavior: '适用的权限、失败、重试、兼容性等异常行为',
      acceptanceCriteria: '可逐条验证的验收标准及前置条件',
      acceptanceResults: '对应每条已确认标准及需求版本的实际结果与证据'
    },
    conditions: { relevantEdges: '范围内有会影响交付的关键异常或边界' },
    ask: {
      actor: '请说明受影响的用户或角色。',
      useCase: '请补充具体使用场景。',
      problem: '请描述当前问题。',
      desiredOutcome: '请补充希望观察到的结果。'
    },
    stages: [
      { id: 'product_review_ready', requires: ['actor', 'useCase', 'problem', 'desiredOutcome'] },
      {
        id: 'development_ready',
        requires: [
          'scope',
          'mainFlow',
          { field: 'edgeBehavior', when: 'relevantEdges' },
          'acceptanceCriteria'
        ],
        confirmation: true
      },
      { id: 'acceptance_ready', requires: ['acceptanceResults'], confirmation: true }
    ],
    routeAt: 'product_review_ready'
  },
  question: {
    filename: 'Question.md',
    sections: [
      ['想确认的问题', '写出希望得到明确回答的问题，有多个问题时逐条列出。'],
      ['使用场景和目标', '说明使用哪个功能，想完成什么或确认什么规则。'],
      ['当前操作与疑惑', '说明已经看到、检查或尝试过的事项。'],
      ['相关版本与环境', '答案因版本、权限、客户端或部署形态变化时填写。'],
      ['参考资料', '可附文档链接、脱敏截图或样例。'],
      ['答复与依据', '答复人填写逐条答复、适用条件和文档或核查结果。']
    ],
    fields: {
      question: '可以明确回答的问题',
      useCase: '相关功能、操作或使用场景',
      answerConditions: '会改变答案的版本、角色、客户端或部署条件',
      answerSource: '与问题匹配的文档、已确认规则或实际核查依据',
      answerRecord: '每个问题的答案、适用条件及依据'
    },
    conditions: { answerDependsOnContext: '答案确实取决于版本、角色、客户端或部署条件' },
    ask: {
      question: '请说明想确认的具体问题。',
      useCase: '请补充相关功能或操作场景。',
      answerConditions: '请补充会影响答案的版本、角色或运行条件。'
    },
    stages: [
      { id: 'triage_ready', requires: ['question', 'useCase'] },
      {
        id: 'answer_ready',
        requires: [{ field: 'answerConditions', when: 'answerDependsOnContext' }, 'answerSource']
      },
      { id: 'closure_ready', requires: ['answerRecord'], confirmation: true }
    ],
    routeAt: 'answer_ready'
  },
  support: {
    filename: 'Support Request.md',
    sections: [
      ['要完成的操作与当前阻塞', '原本要做什么，在哪一步卡住，看到什么结果？'],
      ['影响范围与当前状态', '谁或哪些环境受影响，是否仍在发生，有无绕过方式？'],
      ['发生时间与相关环境', '记录时间窗、时区、服务或项目，以及相关版本、客户端或角色。'],
      ['已尝试的操作与结果', '列出已有检查和恢复操作及各自结果，可说明尚未尝试。'],
      ['排查线索', '可提供请求 ID、错误码或脱敏材料。敏感材料走项目指定入口。'],
      [
        '处理结果与交接',
        '支持团队记录恢复证据、绕过适用范围及遗留问题，或接手方、下一步和关联记录。'
      ]
    ],
    fields: {
      intendedOperation: '用户要完成的操作',
      blocker: '明确的阻塞点及现象',
      impact: '已知的影响范围，允许有边界的未知',
      affectedObject: '可定位的受影响资源、服务或项目',
      correlationId: '可查询的请求 ID',
      resourceAndRole: '与权限问题相关的资源及角色',
      diagnosticWindow: '偶发问题的时间窗和相关运行环境',
      attemptedActions: '已尝试的操作与结果，或明确尚未尝试',
      resolutionEvidence: '恢复后的实际验证',
      workaroundRecord: '绕过方式、适用范围及遗留事项',
      handoffRecord: '接手方、下一步及关联记录'
    },
    conditions: { attemptsAffectDiagnosis: '以前的尝试会改变当前排查路径' },
    ask: {
      intendedOperation: '请说明原本要完成的操作。',
      blocker: '请说明阻塞在哪一步及实际表现。',
      impact: '请补充已知影响范围。',
      affectedObject: '请说明受影响的资源、服务或项目。',
      correlationId: '请提供可查询的请求 ID、涉及资源和角色，或发生时间和环境。',
      attemptedActions: '请说明已尝试的操作和结果。'
    },
    stages: [
      { id: 'triage_ready', requires: ['intendedOperation', 'blocker', 'impact'] },
      {
        id: 'investigation_ready',
        requires: [
          'affectedObject',
          { any: ['correlationId', 'resourceAndRole', 'diagnosticWindow'] },
          { field: 'attemptedActions', when: 'attemptsAffectDiagnosis' }
        ]
      },
      {
        id: 'resolution_or_handoff_ready',
        requires: [{ any: ['resolutionEvidence', 'workaroundRecord', 'handoffRecord'] }],
        confirmation: true
      }
    ],
    routeAt: 'investigation_ready'
  }
}

export function gitLabIssueTemplates() {
  return GITLAB_ISSUE_TYPES.map((kind) => {
    const { filename, sections } = GITLAB_ISSUE_RULES[kind]
    const heading = `<!-- ${GITLAB_ISSUE_RULE_VERSION} ${kind} -->`
    const markdown = sections
      .map(([title, prompt]) => `## ${title}\n<!-- ${prompt} -->`)
      .join('\n\n')
    return { filename, markdown: `${heading}\n\n${markdown}\n` }
  })
}
