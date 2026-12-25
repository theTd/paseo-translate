import { expect, it } from "vitest";
import { translateGoogle } from "./google-nmt";

async function exercise(text: string, translate: (q: string) => string) {
  const sent: string[] = [];
  const [result] = await translateGoogle(
    { texts: [text], pair: { source: "zh-CN", target: "en" } },
    { apiKey: "fixture", model: "nmt" }, Date.now() + 3000, undefined,
    async (_, init) => {
      const { q }: { q: string[] } = JSON.parse(String(init?.body));
      sent.push(...q);
      return Response.json({ data: { translations: q.map(line => ({ translatedText: translate(line) })) } });
    },
  );
  return { sent, result };
}

it("protects entire inline spans with matching backtick runs, including shorter and longer runs inside", async () => {
  const text = "请检查 ``foo `secret` bar`` 和 `a ``hidden`` b`。";
  const { sent, result } = await exercise(text, q => q.replace("请检查", "Check").replace("和", "and"));
  expect(sent).toEqual(["请检查 __PT0_0__ 和 __PT0_1__。"]);
  expect(result).toBe("Check ``foo `secret` bar`` and `a ``hidden`` b`。");
});

it.each([
  "```md\n> ```\nsecret text\n> ```\n```",
  "> ```ts\r\n> secret text\r\n> ```",
  "- ```js\n  secret text\n  ```",
  "1. ~~~js\n   secret text\n   ~~~~",
  "> - ````\n>   ```\n>   secret text\n>   ````",
])("keeps a container fence intact and resumes prose after %s", async fence => {
  const { sent, result } = await exercise("之前\n" + fence + "\n之后", q => q === "之前" ? "Before" : "After");
  expect(sent).toEqual(["之前", "之后"]);
  expect(result).toBe("Before\n" + fence + "\nAfter");
});

it("keeps indented code local for shell, comments, literals and blank lines", async () => {
  const code = '    echo "秘密"\r\n    # 中文注释\r\n\r\n\tconsole.log("秘密");\n    纯文本';
  const { sent, result } = await exercise("之前\n\n" + code + "\n之后", q => q === "之前" ? "Before" : "After");
  expect(sent).toEqual(["之前", "之后"]);
  expect(result).toBe("Before\n\n" + code + "\nAfter");
});

it.each(['    echo "秘密"', ' \techo "秘密"', '    const msg = "你好";', '>     echo "秘密"', '-     echo "秘密"'])(
  "skips the translation request for a code-only block %s", async code => {
    expect(await exercise(code, () => "unexpected")).toEqual({ sent: [], result: code });
  },
);

it("allows indented blocks after headings and horizontal rules", async () => {
  const text = '# 标题\n    echo "secret"\n- - -\n    echo "secret"\n之后';
  expect((await exercise(text, q => q)).sent).toEqual(["标题", "之后"]);
});

it("keeps indented paragraph continuations translatable regardless of the first word", async () => {
  const text = "说明\n    echo 是命令\n    print(示例) 的说明\n    const 可声明常量";
  const { sent, result } = await exercise(text, q => "T:" + q);
  expect(sent).toEqual(["说明", "echo 是命令", "print(示例) 的说明", "const 可声明常量"]);
  expect(result).toBe("T:说明\n    T:echo 是命令\n    T:print(示例) 的说明\n    T:const 可声明常量");
});

it("measures indented code from the current list item and resumes parent prose", async () => {
  const text = '1. 列表\n\n    - 嵌套\n\n      更多说明\n\n          echo "秘密"\n\n    继续\n\n结束';
  const { sent, result } = await exercise(text, q => "T:" + q);
  expect(sent).toEqual(["列表", "嵌套", "更多说明", "继续", "结束"]);
  expect(result).toBe('1. T:列表\n\n    - T:嵌套\n\n      T:更多说明\n\n          echo "秘密"\n\n    T:继续\n\nT:结束');
});

it("does not let an indented code sample containing a fence hide later prose", async () => {
  const text = "    ```js\n    hidden source\n\n之后";
  expect(await exercise(text, () => "After")).toEqual({ sent: ["之后"], result: "    ```js\n    hidden source\n\nAfter" });
});

it("translates prose link labels while keeping code, destinations and images local", async () => {
  const text = "[请修复登录](https://example.com)\n[运行 `npm test`](docs/test_(api).md) ![图片](img.png)";
  const { sent, result } = await exercise(text, q => q.replace("请修复登录", "Fix login").replace("运行", "Run"));
  expect(sent).toHaveLength(2);
  expect(sent[0]).toContain("请修复登录");
  expect(sent[1]).toContain("运行");
  expect(sent.join(" ")).not.toMatch(/example|docs|npm|img|图片|\[|\]/);
  expect(result).toBe("[Fix login](https://example.com)\n[Run `npm test`](docs/test_(api).md) ![图片](img.png)");
});

it.each([
  "__PT0_1__Fix login__PT0_0__",
  "__PT0_0__  __PT0_1__",
  "__PT0_0__Fix](other) [login__PT0_1__",
])("rejects damaged link delimiters despite complete placeholder counts", async answer => {
  await expect(exercise("[请修复登录](https://example.com)", () => answer)).rejects.toThrow("structure");
});

it("accepts reordered whole links but rejects crossed pairs", async () => {
  const links = "[甲](a) 和 [乙](b)";
  const moved = await exercise(links, () => "__PT0_2__B__PT0_3__ and __PT0_0__A__PT0_1__");
  expect(moved.result).toBe("[B](b) and [A](a)");
  await expect(exercise(links, () => "__PT0_0__A__PT0_3__ and __PT0_2__B__PT0_1__")).rejects.toThrow("structure");
});

it("resumes prose when leaving a quote that contains an unclosed code fence", async () => {
  const { sent, result } = await exercise("> ~~~js\n> secret text\n之后", () => "After");
  expect(sent).toEqual(["之后"]);
  expect(result).toBe("> ~~~js\n> secret text\nAfter");
});

it.each(["\n", "\r\n", "\r"])("keeps multiline inline code local with %j line endings", async newline => {
  const code = ["``private alpha", "inner `literal`", "private beta``"].join(newline);
  const text = "检查 " + code + " 完毕" + newline + "之后";
  const { sent, result } = await exercise(text, q => q.replace("检查", "Check").replace("完毕", "done").replace("之后", "After"));
  expect(sent).toEqual(["检查 __PT0_0__ 完毕", "之后"]);
  expect(result).toBe("Check " + code + " done" + newline + "After");
});

it.each(["```", "- ```", "> ```"])("requires closing fences within three columns of the container for %s", async opener => {
  const prefix = opener === "- ```" ? "  " : opener === "> ```" ? "> " : "";
  const block = [opener, prefix + "    ```", prefix + "secret", prefix + "   ```"].join("\n");
  expect(await exercise(block + "\n之后", () => "After")).toEqual({ sent: ["之后"], result: block + "\nAfter" });
});

it.each([
  "运行：\n    ```\nsecret command\n    ```\n后续说明",
  "运行：\n    ```js\n    secret\n    ```\n后续说明",
  "运行：\n- > ```js\n  > secret\n  > ```\n  > 后续说明",
])("resumes prose after indented or nested quote fences in %s", async text => {
  const { sent, result } = await exercise(text, q => q.replace("后续说明", "After"));
  expect(sent).toEqual(["运行：", "后续说明"]);
  expect(result).toBe(text.replace("后续说明", "After"));
});

it.each([
  "- 甲 `\n- 中间\n- 乙 `",
  "# 甲 `\n中间\n# 乙 `",
  "| 甲 ` |\n| 中间 |\n| 乙 ` |",
  "甲 `\n> 中间\n乙 `",
])("does not pair stray backticks across Markdown block boundaries in %s", async text => {
  const { result } = await exercise(text, q => q.replace("中间", "Middle"));
  expect(result).toBe(text.replace("中间", "Middle"));
});

it.each([
  ["\\`", "`npm test`"],
  ["\\\\\\`", "`npm\ntest`"],
  ["\\`", "\\\\`npm test`"],
  ["\\`", "`npm test\\`"],
  ["\\`", "\\``npm test`"],
  ["\\`", "`npm \\`` test`"],
])("respects escaped backticks before prose and code in %s 运行 %s", async (literal, code) => {
  const { sent, result } = await exercise(literal + " 运行 " + code + " 完毕", q =>
    q.replace("运行", "Run").replace("完毕", "done"));
  expect(sent.join(" ")).not.toMatch(/npm|test/);
  expect(result).toBe(literal + " Run " + code + " done");
});

it("restores a URL ending next to an escaped backtick without duplicating the slash", async () => {
  const text = "检查 https://example.com/\\`x`";
  expect((await exercise(text, q => q.replace("检查", "Check"))).result).toBe(text.replace("检查", "Check"));
});

it.each([
  "- ```js\n  > private code\n\n  still code\n\n",
  "1. Example\n   ~~~\n   private code\n\n",
  "> - ```\n>   private code\n>\n> ",
])("resumes prose outside an unclosed list fence: %s", async prefix => {
  const { sent, result } = await exercise(prefix + "请检查测试。", q => q.replace("请检查测试。", "Check the tests."));
  expect(sent).toEqual(prefix.includes("Example") ? ["Example", "请检查测试。"] : ["请检查测试。"]);
  expect(result).toBe(prefix + "Check the tests.");
});
