// extractPromptText 纯函数断言测试（最小 DOM 桩，无依赖）
import { extractPromptText } from "../apps/web/src/lib/promptText.ts";

const text = (t) => ({ nodeType: 3, textContent: t });
const el = (tag, children = [], dataset) => ({
  nodeType: 1, tagName: tag.toUpperCase(), dataset, childNodes: children,
});
const root = (children) => ({ childNodes: children });
const pill = (token) => el("span", [text("缩略图")], { token });

let passed = 0, failed = 0;
function eq(actual, expected, name) {
  if (actual === expected) { passed++; console.log("✔", name); }
  else { failed++; console.log("✘", name, "期望:", JSON.stringify(expected), "实际:", JSON.stringify(actual)); }
}

// 1. 纯文本
eq(extractPromptText(root([text("你好世界")])), "你好世界", "纯文本提取");
// 2. 药丸节点取 data-token 而非内容
eq(extractPromptText(root([text("让"), pill("图1"), text("动起来")])), "让图1动起来", "药丸→token");
// 3. br 转换行
eq(extractPromptText(root([text("a"), el("br"), text("b")])), "a\nb", "br→换行");
// 4. 块级 div 转换行
eq(extractPromptText(root([el("div", [text("第一行")]), el("div", [text("第二行")])])), "第一行\n第二行", "div→换行");
// 5. 混合：多药丸 + 文本
eq(extractPromptText(root([pill("视频2"), text("和"), pill("音频1"), text("合成")])), "视频2和音频1合成", "多药丸混合");
// 6. 空编辑器
eq(extractPromptText(root([])), "", "空内容");
// 7. 退化后的纯文本标记（无 dataset 的普通 span）
eq(extractPromptText(root([el("span", [text("图3")])])), "图3", "普通span按文本提取");
// 8. data-no-extract 元素整个跳过（Agent 编辑区行首的技能胶囊不进 prompt 文本）
eq(
  extractPromptText(root([el("span", [text("技能胶囊")], { noExtract: "" }), text("写个短剧")])),
  "写个短剧",
  "data-no-extract 跳过"
);

console.log(`\n${passed} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);
