import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { cancelTestRpc, endpointTestRpc } from "../shared/endpoint-test";
import { googleLanguage, sameLanguage, type TranslationEndpoint } from "../shared/translate";
import { runEndpointTests, type EndpointResult } from "./run-endpoint-tests";
import { endpointError, endpointLabel } from "./endpoint-order";
import type { Draft } from "./settings-screen";
import type { useTranslate } from "./i18n";

const samples: Record<string, string> = {
  en: "Please check the test results.", zh: "请检查测试结果。", ja: "テスト結果を確認してください。",
  de: "Bitte prüfe die Testergebnisse.", fr: "Vérifiez les résultats du test.",
  es: "Revisa los resultados de la prueba.", ko: "테스트 결과를 확인하세요.",
  ru: "Проверьте результаты теста.", pt: "Verifique os resultados do teste.", ar: "تحقق من نتائج الاختبار.",
};

export function useEndpointTest(draft: Draft | null, revision: string | undefined,
  theme: PluginSurfaceProps["theme"], t: ReturnType<typeof useTranslate>["t"]) {
  const probe = useRpc(endpointTestRpc);
  const cancel = useRpc(cancelTestRpc);
  const [open, setOpen] = useState<"all" | "current" | null>(null);
  const [showBelow, setShowBelow] = useState(false);
  const [hover, setHover] = useState(false);
  const [wide, setWide] = useState(false);
  const [sample, setSample] = useState<string>();
  const [pending, setPending] = useState("");
  const [stopped, setStopped] = useState(false);
  const [results, setResults] = useState<EndpointResult[]>([]);
  const run = useRef<AbortController | null>(null);
  // A draft edit, reload or unmount invalidates the current result and any
  // queued requests. The already dispatched request may still be billed.
  useLayoutEffect(() => {
    setResults([]);
    setStopped(false);
    setOpen(null);
    setSample(undefined);
    return () => run.current?.abort();
  }, [revision, draft?.endpointOrder, draft?.userLanguage, draft?.agentLanguage, draft?.timeoutText]);

  const { colors } = theme;
  const muted = { color: colors.foregroundMuted, fontSize: 13 };
  const ink = { color: colors.foreground };
  const chip = { paddingHorizontal: 10, paddingVertical: 7, borderWidth: 1,
    borderColor: colors.border, borderRadius: 9, backgroundColor: colors.surface1 };
  const trigger = (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      {wide && hover && !open && !pending && (
        <Text pointerEvents="none" style={{ ...muted, position: "absolute", right: "100%", marginRight: 8,
          width: 190, fontSize: 11, textAlign: "right", backgroundColor: colors.surface1, padding: 4, borderRadius: 6 }}>
          {t("testHint")}
        </Text>
      )}
      <Pressable accessibilityRole="button" accessibilityLabel={t("testButton")} accessibilityHint={t("testHint")} accessibilityState={{ expanded: open === "all" }}
        onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
        onFocus={() => setHover(true)} onBlur={() => setHover(false)}
        onPress={() => { setHover(false); setOpen(open === "all" ? null : "all"); }}
        disabled={!!pending} style={{ ...chip, opacity: pending ? 0.5 : 1, flexDirection: "row", alignItems: "center", gap: 5 }}>
        <Text style={ink}>⚡︎</Text>
        <Text style={ink}>{t("testButton")}</Text>
        <Text style={muted}>{open === "all" ? "▴" : "▾"}</Text>
      </Pressable>
    </View>
  );

  const currentTrigger = (
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open === "current" }}
      disabled={!!pending} style={{ ...chip, opacity: pending ? 0.5 : 1 }}
      onPress={() => setOpen(open === "current" ? null : "current")}>
      <Text style={ink}>⚡︎ {t("testCurrent")}</Text>
    </Pressable>
  );

  function menu(active: Draft, index: number, saved: TranslationEndpoint[], currentOnly = false) {
    if (open !== (currentOnly ? "current" : "all")) return null;
    const pair = { source: active.userLanguage.trim(), target: active.agentLanguage.trim() };
    if (sameLanguage(pair.source, pair.target)) return <Text style={muted}>{t("sameLanguageHint")}</Text>;
    const lang = googleLanguage(pair.source).toLowerCase().split(/[-_]/)[0];
    const text = sample ?? (Object.hasOwn(samples, lang) ? samples[lang] : "");
    const timeout = Number(active.timeoutText);
    const jobs = active.endpointOrder.map((row, rank) => {
      const label = endpointLabel(row, t("newEndpoint"));
      const parsed = endpointTestRpc.input.safeParse({
        id: String(rank), // A unique run prefix is added only on dispatch.
        endpoint: row, pair, sample: text, timeoutMs: timeout,
      });
      const allowed = !endpointError(row, saved);
      return { label, rank, input: allowed && parsed.success ? parsed.data : null };
    });
    const enabled = jobs.filter(job => active.endpointOrder[job.rank].enabled !== false);
    const valid = enabled.filter(job => job.input).length;

    async function start(batch: typeof jobs) {
      if (run.current) return;
      const controller = new AbortController();
      run.current = controller;
      setShowBelow(currentOnly);
      setOpen(null);
      setStopped(false);
      setResults([]);
      try {
        await runEndpointTests(batch, controller.signal, probe, cancel, setPending,
          item => setResults(previous => [...previous, item]));
      } finally {
        run.current = null;
        setPending("");
      }
    }
    const action = (title: string, batch: typeof jobs, disabled: boolean) => (
      <Pressable accessibilityRole="button" disabled={disabled} onPress={() => void start(batch)}
        style={{ ...chip, opacity: disabled ? 0.45 : 1 }}>
        <Text style={ink}>{title}</Text>
      </Pressable>
    );
    return (
      <View style={{ ...chip, gap: 10, padding: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Text style={muted}>{pair.source} → {pair.target}</Text>
          <TextInput value={text} onChangeText={value => { setSample(value); setResults([]); }} maxLength={160} placeholder={t("testSample")}
            accessibilityLabel={t("testSample")} placeholderTextColor={colors.foregroundMuted}
            style={{ ...ink, backgroundColor: colors.surface2, borderRadius: 7, padding: 8, flexGrow: 1, maxWidth: "100%" }} />
          {action(t("testCurrent"), [jobs[index]], !jobs[index].input)}
          {!currentOnly && jobs.length > 1 && action(t("testAll", { n: valid }), enabled, !valid)}
        </View>
        <Text style={muted}>{t("testCost", { seconds: timeout >= 1000 ? Math.min(20, timeout / 1000) : 20 })}</Text>
        {!jobs[index].input && <Text style={{ color: colors.statusDanger }}>
          {!text.trim() ? t("testSample") : t("testCheck")}
        </Text>}
      </View>
    );
  }

  const times = results.flatMap(({ result }) => result !== "skipped" && "ms" in result ? [result.ms] : []);
  const strip = (pending || results.length > 0) ? (
    <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
      <Text style={muted}>{t("testTime")}</Text>
      {results.map(({ rank, label, result }) => {
        const skipped = result === "skipped";
        const ok = !skipped && "ms" in result;
        const best = ok && !stopped && !pending && times.length > 1 && result.ms === Math.min(...times);
        const detail = skipped ? t("testSkipped") : ok ? result.ms + " ms"
          : t(result.error) + (result.status ? " (" + result.status + ")" : "");
        return <Text key={rank} style={{ color: best ? colors.statusSuccess : skipped ? colors.foregroundMuted
          : ok ? colors.foreground : colors.statusDanger }}>{rank + 1} {label} · {detail}{best ? " · " + t("testFastest") : ""}</Text>;
      })}
      {stopped ? <Text style={muted}>{t("stopped")}</Text> : pending ? <Text style={muted}>{pending}…</Text> : null}
      <Pressable accessibilityRole="button" accessibilityLabel={pending ? t("testStop") : t("testClose")}
        style={{ marginLeft: "auto", padding: 6 }}
        onPress={() => {
          if (!pending) setResults([]);
          else { setStopped(true); run.current?.abort(); }
        }}>
        <Text style={muted}>{pending ? t("testStop") : "✕"}</Text>
      </Pressable>
    </View>
  ) : null;
  return { trigger, currentTrigger, menu, strip: showBelow ? null : strip, currentStrip: showBelow ? strip : null, setWide };
}
