// lib/tasks/desktop.mjs — 桌面客户端（WorkBuddy Desktop 5.5.6）行为指纹事件链。
// 移植 internal/upstream/desktop.go 的事件序列构造函数。
import { createHash } from "node:crypto";

export const DESKTOP_UA = "WorkBuddy/5.5.6 WorkBuddy/5.5.6 CLI/2.137.1";

export function deriveID(uid, salt) {
  return createHash("sha256").update(`${salt}:${uid}`).digest("hex").slice(0, 36);
}

export function desktopFingerprint(a) {
  const now = Date.now();
  return {
    timezone: "Asia/Shanghai", reportDelay: 2000, userId: a.uid,
    username: a.nickname || a.uid, userNickname: a.nickname || a.uid,
    product: "SaaS", releaseDate: 1789036585355,
    commit: "5f9692923c93033111c51ad7b003eb80204a9b75",
    ideName: "WorkBuddy", ideType: "WorkBuddy", ideVersion: "5.5.6",
    machineId: deriveID(a.uid, "machine"), sessionId: deriveID(a.uid, "session"),
    extName: "workbuddy-desktop", extVersion: "5.5.6",
    os: "win32", arch: "x64", osVersion: "10.0.26220",
    cpuCores: 20, memorySize: 24, timestamp: now, presentAt: now,
  };
}

export function desktopChatSequence(conversationID, requestID, messageID, modelID, modelName) {
  const mk = (code, extra = {}) => ({ eventCode: code, ...extra });
  return [
    mk("agent_task_created", {
      source: "LOCAL", name: "working", task_target: "local", mode: "craft",
      requestModelId: modelID, requestModelName: modelName,
      has_repo: false, repo_type: "none", workspace_type: "empty",
      has_connector: false, connector_types: [], has_mention: false, mention_types: [],
      has_template: false, action: "", template_name: "",
      has_expert: false, expert_id: "", expert_name: "", expert_industry_id: "",
      has_skill: false, skill_names: [],
      conversationId: conversationID, messageId: messageID, buddyId: "", buddyName: "",
    }),
    mk("chat_message_send", {
      messageId: messageID + "-assistant", historyCount: 0, isContextTruncated: false, currentStepCount: 1,
      traceId: requestID, rootRequestId: requestID, parentConversationId: conversationID,
      agentName: "cli", agentType: "main",
    }),
    mk("chat_request_send", {
      inputLength: 24, isPlan: false, isAutoExecuteTerminal: false, isAutoModify: false,
      codebaseEnable: false, maxToken: 0, maxSteps: 500, temperature: 0, maxRetries: 0,
      mentionContexts: [], knowledgeId: [], knowledgeName: [], codebaseId: "", mentionContextCount: 0,
      command: "", recommendId: "", skillId: "", skillCount: 0, totalCount: 0,
      traceId: requestID, rootRequestId: requestID, parentConversationId: conversationID,
      agentName: "cli", agentType: "main",
      "codebuddy.session_id": conversationID, "codebuddy.conversation_request_id": requestID,
    }),
    mk("chat_message_response", {
      messageId: messageID + "-assistant", responseModelId: modelID,
      inputToken: 120, outputToken: 80, totalToken: 200, cachedTokens: 0, cachedWriteTokens: 0, cachedMissTokens: 0,
      isSuccessful: true, messageErrorCode: "", finishReason: "stop", firstTokenAt: Date.now(),
      traceId: requestID, conversationId: conversationID, rootRequestId: requestID,
      parentConversationId: conversationID, agentName: "cli", agentType: "main",
      "codebuddy.session_id": conversationID, "codebuddy.conversation_request_id": requestID,
    }),
    mk("chat_message_status", {
      messageId: messageID + "-assistant", messageErrorCode: "0", traceId: requestID,
      rootRequestId: requestID, parentConversationId: conversationID, agentName: "cli", agentType: "main",
    }),
    mk("chat_request_response", {
      mode: "craft", toolCallCount: 0, inputToken: 120, outputToken: 80, totalToken: 200,
      cachedTokens: 0, cachedWriteTokens: 0, cachedMissTokens: 0,
      isSuccessful: true, messageErrorCode: "", finishReason: "stop",
      rootRequestId: requestID, parentConversationId: conversationID,
    }),
  ];
}

export function desktopBuddyAppSequence(buddyID = "cb_y5Dy46tPQGGWtueMxXbe", buddyName = "企鹅教师助手") {
  const mk = (code, extra = {}) => ({ eventCode: code, mode: "LOCAL", buddyId: buddyID, buddyName, ...extra });
  return [
    mk("buddyapp_discover_click"),
    mk("buddyapp_show", { elementId: buddyID, elementName: buddyName, position: 2 }),
    mk("buddyapp_enter_click", { elementId: buddyID, elementName: buddyName, position: 2, isFirstPage: "1" }),
    mk("buddyapp_auth_confirm_click", { elementId: buddyID, elementName: buddyName }),
    mk("buddyapp_bindaccount_skip_click", { elementId: buddyID, elementName: buddyName }),
  ];
}

export function desktopAutomationCreateEvent(name) {
  return {
    eventCode: "automated_task_create_suc", name, source: "manually",
    modelId: "fast-model", modelIsThinking: true, connectorCount: 0,
    skills: "", skillCount: 0, scheduleType: "once", mode: "LOCAL",
  };
}

export function desktopTemplateUseSequence(conversationID, requestID, templateID, templateName) {
  const events = desktopChatSequence(conversationID, requestID, "msg-" + templateID, "fast-model", "fast-model");
  events.push(
    { eventCode: "agent_task_created_with_template", mode: "working", isCustomModel: false, id: templateID, name: templateName, requestId: requestID },
    { eventCode: "template_used", template_id: templateID, task_mode: "working" },
  );
  return events;
}

export function desktopPlaybookPromptSequence(conversationID, requestID, caseID, caseName) {
  const events = desktopChatSequence(conversationID, requestID, "msg-pb", "fast-model", "fast-model");
  const payload = { id: caseID, name: caseName, type: "document", categoryId: "", categoryName: "" };
  events.push(
    { eventCode: "web_element_click", pageName: "playbook_detail", elementId: "playbook_ctaClick", elementName: caseName, source: "discover" },
    { eventCode: "playbook_cta_click", source: "discover", position: 0, ...payload },
    { eventCode: "playbook_prompt_send", conversationId: conversationID, requestId: requestID, ...payload },
  );
  return events;
}

export function desktopDesignCanvasSequence(conversationID, requestID) {
  const events = desktopChatSequence(conversationID, requestID, "msg-canvas", "fast-model", "fast-model");
  events.push(
    { eventCode: "wbx_design_canvas_task_create", conversationId: conversationID, requestId: requestID, source: "summon_keyword", cost: 12000, isSuccessful: true },
    { eventCode: "wbx_design_canvas_open", conversationId: conversationID, requestId: requestID, id: "ardot-file-" + requestID.slice(-8), source: "summon_keyword", type: "page", cost: 13000, isSuccessful: true },
  );
  return events;
}
