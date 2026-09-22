/**
 * 从 contentEditable 编辑器 DOM 提取纯文本：
 * - 药丸节点（data-token 属性）取其 token 文本（如「图1」）
 * - data-no-extract 元素整个跳过（如 Agent 编辑区行首的技能胶囊——会话级状态不是文本内容）
 * - <br> 与块级元素（div/p）转换为换行
 * - 其余取 textContent
 * 抽成纯函数便于单测（测试用最小 DOM 桩即可驱动）。
 */
export function extractPromptText(root: {
  childNodes: ArrayLike<unknown>;
}): string {
  let out = "";

  const walk = (node: unknown): void => {
    const n = node as {
      nodeType: number;
      textContent?: string | null;
      dataset?: { token?: string; noExtract?: string };
      tagName?: string;
      childNodes?: ArrayLike<unknown>;
    };
    // TEXT_NODE
    if (n.nodeType === 3) {
      out += n.textContent ?? "";
      return;
    }
    // 非元素节点忽略
    if (n.nodeType !== 1) return;
    // 药丸节点：原子替换为 token
    if (n.dataset?.token) {
      out += n.dataset.token;
      return;
    }
    // 标记跳过的元素（技能胶囊等内嵌 UI，不属于 prompt 文本）
    if (n.dataset?.noExtract !== undefined) return;
    if (n.tagName === "BR") {
      out += "\n";
      return;
    }
    const isBlock = n.tagName === "DIV" || n.tagName === "P";
    if (isBlock && out.length > 0 && !out.endsWith("\n")) out += "\n";
    if (n.childNodes) {
      for (let i = 0; i < n.childNodes.length; i++) walk(n.childNodes[i]);
    }
  };

  for (let i = 0; i < root.childNodes.length; i++) walk(root.childNodes[i]);
  return out;
}
