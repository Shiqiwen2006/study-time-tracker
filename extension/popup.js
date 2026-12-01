const elements = Object.fromEntries([
  "status-dot", "status-label", "status-detail", "browser", "current-domain", "last-success",
  "pair-form", "pair-token", "connect", "disconnect", "feedback",
  "file-permission", "file-help", "file-settings",
].map(id => [id, document.getElementById(id)]));
let busy = false;
let browser = "chrome";
const localLabels = { pdf: "本地 PDF", ebook: "本地电子书", text: "本地文本", web: "本地网页", table: "本地表格", image: "本地图片" };

function showStatus(status = {}) {
  browser = status.browser === "edge" ? "edge" : "chrome";
  elements.browser.textContent = status.browser === "edge" ? "Edge" : "Chrome";
  elements["status-dot"].className = `dot${status.connected ? " connected" : status.configured ? " warning" : ""}`;
  elements["status-label"].textContent = status.connected ? "已连接本机" : status.configured ? "等待桌面程序" : "尚未配对";
  elements["status-detail"].textContent = status.error || (status.connected ? "连接正常，具体计时状态请查看桌面程序。" : "在下方粘贴桌面程序提供的配对码。");
  elements["current-domain"].textContent = status.domain || localLabels[status.local_document] || "当前无可报告来源";
  elements["file-permission"].textContent = status.file_access_allowed === true ? "已允许" : "未允许";
  elements["file-help"].textContent = status.file_access_allowed === true
    ? "本地阅读权限已开启，仅报告文件类别，不报告文件名或路径。"
    : "要统计本地 PDF 等阅读文件，请在扩展详情中开启“允许访问文件网址”。未开启不影响学习网站统计。";
  elements["last-success"].textContent = status.last_success
    ? new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(status.last_success))
    : "—";
  elements["pair-token"].placeholder = status.configured ? "已保存；输入新配对码可更换" : "粘贴桌面程序提供的配对码";
  elements.disconnect.hidden = !status.configured;
}

function feedback(text, error = false) {
  elements.feedback.textContent = text;
  elements.feedback.className = `feedback${error ? " error" : ""}`;
}

function setBusy(value) {
  busy = value;
  elements.connect.disabled = value;
  elements.disconnect.disabled = value;
}

async function refresh() {
  if (busy) return;
  try {
    showStatus(await chrome.runtime.sendMessage({ type: "STUDYTIME_GET_STATUS" }));
  } catch {
    feedback("扩展暂时未响应，请关闭此窗口后重新打开。", true);
  }
}

elements["pair-form"].addEventListener("submit", async event => {
  event.preventDefault();
  if (busy) return;
  setBusy(true);
  feedback("");
  try {
    const result = await chrome.runtime.sendMessage({ type: "STUDYTIME_SAVE_TOKEN", token: elements["pair-token"].value });
    if (!result?.ok) feedback(result?.error || "配对失败，请重试。", true);
    else {
      elements["pair-token"].value = "";
      showStatus(result.status);
      feedback(result.status.connected ? "配对成功。计时结果请查看桌面程序。" : "配对码已保存；桌面程序启动后会自动重试。", !result.status.connected);
    }
  } catch {
    feedback("保存失败，请重新打开扩展后重试。", true);
  } finally {
    setBusy(false);
  }
});

elements.disconnect.addEventListener("click", async () => {
  if (busy) return;
  setBusy(true);
  try {
    const result = await chrome.runtime.sendMessage({ type: "STUDYTIME_DISCONNECT" });
    if (!result?.ok) feedback(result?.error || "断开失败。", true);
    else {
      elements["pair-token"].value = "";
      showStatus(result.status);
      feedback("已断开并清除配对码。浏览器时间将停止上报。");
    }
  } catch {
    feedback("断开失败，请重试。", true);
  } finally {
    setBusy(false);
  }
});

elements["file-settings"].addEventListener("click", async () => {
  try {
    await chrome.tabs.create({ url: `${browser}://extensions/?id=${chrome.runtime.id}` });
  } catch {
    feedback("请手动打开浏览器扩展管理页，进入本扩展的详情并开启文件访问权限。", true);
  }
});

void refresh();
setInterval(() => void refresh(), 2000);
