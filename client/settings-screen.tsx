import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useEndpointTest } from "./endpoint-test";
import { useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import {
  BUILT_IN_TRANSLATION_PROMPT_TEMPLATE,
  MAX_ENDPOINTS,
  allEndpointsPaused,
  canTranslateWith,
  endpointCapabilities,
  sameLanguage,
  supportsLanguagePair,
  incompleteEndpoint,
  type TranslationEndpoint,
  translationLlmModel,
  translationLlmProject,
  resolveTranslationSystemPrompt,
  translateProvidersRpc,
  translateSettings,
} from "../shared/translate";
import {
  PLUGIN_LOCALES,
  PLUGIN_LOCALE_NATIVE_NAMES,
  useTranslate,
  type UiLanguageSetting,
} from "./i18n";
import {
  AI_STUDIO_URL,
  editRow,
  emptyOrder,
  removeRow,
  endpointError,
  endpointLabel,
  isAiStudioEndpoint,
  loadOrder,
  moveRow,
  saveOrder,
  newEndpoint,
  type EndpointDraft,
} from "./endpoint-order";

type ReadySettings = Extract<SettingsState<typeof translateSettings.schema>, { status: "ready" }>;

export interface Draft {
  revision: string;
  endpointOrder: EndpointDraft[];
  commandArgs: string[];
  systemPrompt: string;
  domainContext: string;
  extraRules: string;
  userLanguage: string;
  agentLanguage: string;
  commandText: string;
  claudeExecutablePath: string;
  claudeConfigDir: string;
  codexExecutablePath: string;
  timeoutText: string;
  contextIdleText: string;
  contextMaxCharsText: string;
  translatePrompts: boolean;
  translateResponses: boolean;
  translateNotifications: boolean;
  translateReasoning: boolean;
  translateAllTimelines: boolean;
  translationContextEnabled: boolean;
  claudePromptTranslationOptIn: boolean;
  uiLanguage: UiLanguageSetting;
  innerAgentEnv: ReadySettings["values"]["innerAgentEnv"];
}

function draftFrom(settings: ReadySettings): Draft {
  const values = settings.values;
  const endpointOrder = loadOrder(values.endpoints);
  return {
    revision: settings.revision,
    endpointOrder,
    commandArgs: values.innerAgentCommand,
    systemPrompt: values.translationSystemPrompt,
    domainContext: values.translationDomainContext,
    extraRules: values.translationExtraRules,
    userLanguage: values.userLanguage,
    agentLanguage: values.agentLanguage,
    commandText: values.innerAgentCommand.join(" "),
    claudeExecutablePath: values.claudeExecutablePath,
    claudeConfigDir: values.claudeConfigDir,
    codexExecutablePath: values.codexExecutablePath,
    timeoutText: String(values.translationTimeoutMs),
    contextIdleText: String(values.translationContextIdleMinutes),
    contextMaxCharsText: String(values.translationContextMaxChars),
    translatePrompts: values.translatePrompts,
    translateResponses: values.translateResponses,
    translateNotifications: values.translateNotifications,
    translateReasoning: values.translateReasoning,
    translateAllTimelines: values.translateAllTimelines,
    translationContextEnabled: values.translationContextEnabled,
    claudePromptTranslationOptIn: values.claudePromptTranslationOptIn === true,
    uiLanguage: values.uiLanguage,
    innerAgentEnv: values.innerAgentEnv,
  };
}

export function TranslateSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(translateSettings);
  // Before the stored settings arrive, render in the device locale; once
  // ready, follow the stored interface-language choice.
  const { t } = useTranslate(
    settings.status === "ready" ? settings.values.uiLanguage : "system",
  );
  const mutedStyle = useMemo(() => ({ color: theme.colors.foregroundMuted }), [theme]);
  // Multiline prompt editor: the form kit's SettingsInput is single-line, so
  // this row composes SettingsRow with a raw TextInput on theme tokens.
  const promptInputStyle = useMemo(
    () => ({
      color: theme.colors.foreground,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      paddingVertical: 8,
      paddingHorizontal: 10,
      minHeight: 72,
      textAlignVertical: "top" as const,
    }),
    [theme],
  );
  const promptPreviewStyle = useMemo(
    () => ({
      color: theme.colors.foregroundMuted,
      backgroundColor: theme.colors.surface2,
      borderRadius: 8,
      padding: 10,
      fontSize: 12,
      lineHeight: 18,
    }),
    [theme],
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const invalidField = useRef<SettingsInputHandle>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  // The target editor may have to mount first. Only Save requests focus.
  useEffect(() => {
    if (focusRequest) invalidField.current?.focus();
  }, [focusRequest]);
  // Never recycle an ID after deleting a draft row.
  const nextRowId = useRef(MAX_ENDPOINTS);
  const [advancedRow, setAdvancedRow] = useState<number | null>(null);
  const [contextOpen, setContextOpen] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  // Bumped only when the displayed form must reset (discard or save); editing
  // alone must not remount the inputs or the focused field loses focus.
  const [formResetCount, setFormResetCount] = useState(0);
  const [pickedProvider, setPickedProvider] = useState("");
  const [pickerFillCount, setPickerFillCount] = useState(0);
  const [pickerNote, setPickerNote] = useState<string | null>(null);

  const listProviders = useRpc(translateProvidersRpc);
  const providersQuery = useQuery({
    queryKey: ["translate", "providers"],
    queryFn: () => listProviders({}),
    staleTime: 30_000,
    retry: 1,
  });
  const providerOptions = useMemo(
    () =>
      (providersQuery.data?.providers ?? []).map((provider) => ({
        label: `${provider.label} (${provider.status})`,
        value: provider.id,
      })),
    [providersQuery.data],
  );

  const ready = settings.status === "ready" ? settings : null;
  // Latest snapshot for starting a draft on the first edit after a reload.
  const readyRef = useRef<ReadySettings | null>(null);
  readyRef.current = ready;
  const test = useEndpointTest(draft, ready?.revision, theme, t);
  const active = draft ?? (ready === null ? null : draftFrom(ready));
  const errors = useMemo(
    () => active?.endpointOrder.map(row => endpointError(row, ready?.values.endpoints)) ?? [],
    [active, ready?.values.endpoints],
  );

  const patch = useCallback((changes: Partial<Draft> | ((draft: Draft) => Partial<Draft>)) => {
    setDraftError(null);
    setDraft((current) => {
      const base = current ?? (readyRef.current === null ? null : draftFrom(readyRef.current));
      return base === null ? null : { ...base, ...(typeof changes === "function" ? changes(base) : changes) };
    });
  }, []);

  function addEndpoint() {
    if (!active || emptyOrder(active.endpointOrder) || active.endpointOrder.length >= MAX_ENDPOINTS) return;
    const row = newEndpoint(nextRowId.current++);
    patch(({ endpointOrder }) => ({ endpointOrder: [...endpointOrder, row] }));
    setSelectedIndex(active.endpointOrder.length);
  }

  function editEndpoint(row: EndpointDraft, changes: Partial<TranslationEndpoint>) {
    patch(({ endpointOrder, revision }) => revision !== active?.revision ? {} : {
      endpointOrder: endpointOrder.map(entry => editRow(entry, row, changes)),
    });
  }

  const pickProvider = useCallback(
    (id: string) => {
      setPickedProvider(id);
      const option = providersQuery.data?.providers.find((provider) => provider.id === id) ?? null;
      if (option === null) return;
      if (option.command !== null) {
        patch({ commandText: option.command.join(" "), commandArgs: option.command });
        setPickerFillCount((count) => count + 1);
        setPickerNote(
          option.acp === "adapter"
            ? t("pickerAdapterNote", { label: option.label })
            : t("pickerKnownNote", { label: option.label }),
        );
        return;
      }
      setPickerNote(t("pickerUnknownNote", { label: option.label }));
    },
    [providersQuery.data, patch, t],
  );

  const changeSystemPrompt = useCallback((systemPrompt: string) => patch({ systemPrompt }), [patch]);
  const changeDomainContext = useCallback(
    (domainContext: string) => patch({ domainContext }),
    [patch],
  );
  const changeExtraRules = useCallback((extraRules: string) => patch({ extraRules }), [patch]);
  // The custom-prompt editor stays out of the way until asked for: most
  // users only need Additional rules, and a full replacement silently stops
  // following built-in prompt improvements.
  const [customPromptOpen, setCustomPromptOpen] = useState(false);
  const [promptPreviewOpen, setPromptPreviewOpen] = useState(false);
  const togglePromptPreview = useCallback(() => setPromptPreviewOpen((open) => !open), []);
  const openCustomPrompt = useCallback(() => {
    setCustomPromptOpen(true);
    setDraft((current) => {
      const base = current ?? (readyRef.current === null ? null : draftFrom(readyRef.current));
      if (base === null || base.systemPrompt.trim().length > 0) return base;
      return { ...base, systemPrompt: BUILT_IN_TRANSLATION_PROMPT_TEMPLATE };
    });
  }, []);
  const revertToBuiltInPrompt = useCallback(() => {
    setCustomPromptOpen(false);
    patch({ systemPrompt: "" });
  }, [patch]);
  const changeUserLanguage = useCallback(
    (userLanguage: string) => patch({ userLanguage }),
    [patch],
  );
  const changeAgentLanguage = useCallback(
    (agentLanguage: string) => patch({ agentLanguage }),
    [patch],
  );
  const changeCommand = useCallback((commandText: string) => patch({ commandText }), [patch]);
  const changeClaudePath = useCallback(
    (claudeExecutablePath: string) => patch({ claudeExecutablePath }),
    [patch],
  );
  const changeClaudeConfigDir = useCallback(
    (claudeConfigDir: string) => patch({ claudeConfigDir }),
    [patch],
  );
  const changeCodexPath = useCallback(
    (codexExecutablePath: string) => patch({ codexExecutablePath }),
    [patch],
  );
  const changeTimeout = useCallback((timeoutText: string) => patch({ timeoutText }), [patch]);
  const changeContextIdle = useCallback(
    (contextIdleText: string) => patch({ contextIdleText }),
    [patch],
  );
  const changeContextMaxChars = useCallback(
    (contextMaxCharsText: string) => patch({ contextMaxCharsText }),
    [patch],
  );
  const toggleContext = useCallback(
    (translationContextEnabled: boolean) => patch({ translationContextEnabled }),
    [patch],
  );
  const toggleClaudeHiddenTranslation = useCallback(
    (claudePromptTranslationOptIn: boolean) => patch({ claudePromptTranslationOptIn }),
    [patch],
  );
  const togglePrompts = useCallback(
    (translatePrompts: boolean) => patch({ translatePrompts }),
    [patch],
  );
  const toggleResponses = useCallback(
    (translateResponses: boolean) => patch({ translateResponses }),
    [patch],
  );
  const toggleReasoning = useCallback(
    (translateReasoning: boolean) => patch({ translateReasoning }),
    [patch],
  );
  const toggleNotifications = useCallback(
    (translateNotifications: boolean) => patch({ translateNotifications }),
    [patch],
  );
  const toggleAllTimelines = useCallback(
    (translateAllTimelines: boolean) => patch({ translateAllTimelines }),
    [patch],
  );
  const changeUiLanguage = useCallback(
    (uiLanguage: UiLanguageSetting) => patch({ uiLanguage }),
    [patch],
  );
  const uiLanguageOptions = useMemo(
    () => [
      { label: t("uiLanguageSystem"), value: "system" as UiLanguageSetting },
      ...PLUGIN_LOCALES.map((locale) => ({
        label: PLUGIN_LOCALE_NATIVE_NAMES[locale],
        value: locale as UiLanguageSetting,
      })),
    ],
    [t],
  );

  const discard = useCallback(() => {
    setSelectedIndex(0);
    setDraft(null);
    setDraftError(null);
    setCustomPromptOpen(false);
    setContextOpen(false);
    setAdvancedRow(null);
    setPickedProvider("");
    setPickerNote(null);
    setFormResetCount((count) => count + 1);
  }, []);

  const save = useCallback(async () => {
    if (ready === null || active === null) return;
    const invalid = errors.findIndex((error, i) => {
      if (!error) return false;
      // Preserve an untouched incomplete import when saving unrelated changes.
      const row = active.endpointOrder[i];
      const saved = ready.values.endpoints[row.rowId];
      if (!saved || row.baseUrl !== saved.baseUrl || row.apiKey !== saved.apiKey ||
          row.model !== saved.model || row.protocol !== saved.protocol) return true;
      // An unchanged legacy key may be paused, but never activated or probed.
      return error === "invalidApiKey" ? row.enabled !== false : !incompleteEndpoint(saved);
    });
    const endpoints = saveOrder(active.endpointOrder);
    if (invalid >= 0 && endpoints.length) {
      setSelectedIndex(invalid);
      setFocusRequest(count => count + 1);
      setDraftError(t(errors[invalid]!));
      return;
    }
    const pair = { source: active.userLanguage, target: active.agentLanguage };
    const unsupported = endpoints.findIndex(e => e.enabled !== false && !supportsLanguagePair(e, pair));
    if (unsupported !== -1 && !sameLanguage(pair.source, pair.target) &&
        !endpoints.some(e => canTranslateWith(e, pair))) {
      setSelectedIndex(unsupported);
      setDraftError(t("regionRequired"));
      return;
    }
    const timeoutMs = Number(active.timeoutText);
    if (!translateSettings.schema.shape.translationTimeoutMs.safeParse(timeoutMs).success) {
      setDraftError(t("timeoutNotANumber"));
      return;
    }
    const contextIdleMinutes = Number(active.contextIdleText);
    const contextMaxChars = Number(active.contextMaxCharsText);
    const { translationContextIdleMinutes, translationContextMaxChars } = translateSettings.schema.shape;
    const validIdle = translationContextIdleMinutes.safeParse(contextIdleMinutes).success;
    if (!validIdle || !translationContextMaxChars.safeParse(contextMaxChars).success) {
      setContextOpen(true);
      setDraftError(t(validIdle ? "contextMaxCharsNotANumber" : "contextIdleNotANumber"));
      return;
    }
    // The picker and stored argv can contain paths with spaces. Only split manually edited text.
    const command = active.commandText === active.commandArgs.join(" ")
      ? active.commandArgs : active.commandText.trim().split(/\s+/).filter(Boolean);
    const saved = await ready.save(
      {
        endpoints,
        // An unedited copy of the seeded built-in template resolves to the
        // same prompt, but saved verbatim it would stop following built-in
        // prompt updates; store it as "use the built-in prompt" instead.
        translationSystemPrompt:
          active.systemPrompt.trim() === BUILT_IN_TRANSLATION_PROMPT_TEMPLATE.trim()
            ? ""
            : active.systemPrompt,
        translationDomainContext: active.domainContext,
        translationExtraRules: active.extraRules,
        userLanguage: active.userLanguage,
        agentLanguage: active.agentLanguage,
        innerAgentCommand: command,
        innerAgentEnv: active.innerAgentEnv,
        claudeExecutablePath: active.claudeExecutablePath,
        claudeConfigDir: active.claudeConfigDir,
        codexExecutablePath: active.codexExecutablePath,
        translatePrompts: active.translatePrompts,
        translateResponses: active.translateResponses,
        translateNotifications: active.translateNotifications,
        translateReasoning: active.translateReasoning,
        translateAllTimelines: active.translateAllTimelines,
        translationContextEnabled: active.translationContextEnabled,
        claudePromptTranslationOptIn: active.claudePromptTranslationOptIn,
        translationContextIdleMinutes: contextIdleMinutes,
        translationContextMaxChars: contextMaxChars,
        uiLanguage: active.uiLanguage,
        translationTimeoutMs: timeoutMs,
      },
      active.revision,
    );
    if (saved) {
      discard();
      setSelectedIndex(selectedIndex);
      await ready.reload();
    }
  }, [ready, active, discard, selectedIndex, errors, t]);

  const sectionInfo = useMemo<ReactNode>(
    () => <Text style={mutedStyle}>{t("settingsInfo")}</Text>,
    [mutedStyle, t],
  );
  const instructionsInfo = useMemo<ReactNode>(
    () => <Text style={mutedStyle}>{t("sectionInstructionsInfo")}</Text>,
    [mutedStyle, t],
  );
  const agentsInfo = useMemo<ReactNode>(
    () => <Text style={mutedStyle}>{t("sectionAgentsInfo")}</Text>,
    [mutedStyle, t],
  );

  if (settings.status === "loading") {
    return <Text style={mutedStyle}>{t("loadingSettings")}</Text>;
  }
  if (ready === null || active === null) {
    return (
      <SettingsSection title={t("settingsTitle")}>
        <Text accessibilityRole="alert" style={mutedStyle}>
          {settings.status === "error" || settings.status === "invalid"
            ? settings.error
            : t("settingsUnavailable")}
        </Text>
        <SettingsAction label={t("retry")} actionLabel={t("reload")} onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction
            label={t("resetDefaults")}
            actionLabel={t("reset")}
            onPress={settings.reset}
          />
        ) : null}
      </SettingsSection>
    );
  }

  // SettingsInput only reads initialValue on mount. Reset the whole form after
  // saving/discarding, and just the key field when its destination changes.
  const formKey = String(formResetCount);
  const protocolOptions = [
    { label: t("protocolResponses"), value: "responses" as const },
    { label: t("protocolChatCompletions"), value: "chat-completions" as const },
    { label: "Google Cloud Translation", value: "google-nmt" as const },
  ];
  const rows = active.endpointOrder;
  const index = Math.min(selectedIndex, rows.length - 1);
  const row = rows[index];
  const isGoogle = row.protocol === "google-nmt";
  const caps = endpointCapabilities(row);
  const showOptions = !caps.custom || (advancedRow === row.rowId && !!row.baseUrl.trim());
  const same = sameLanguage(active.userLanguage, active.agentLanguage);
  const selectedError = errors[index];
  const isChat = row.protocol === "chat-completions";
  const isAiStudio = isAiStudioEndpoint(row);
  const showAiStudioExample = isAiStudio || (isChat && AI_STUDIO_URL.startsWith(row.baseUrl.trim()));
  const hasOrder = rows.length > 1;
  const empty = emptyOrder(rows);
  const errorTarget = isGoogle
    ? (selectedError === "invalidProject" ? "project" : "key")
    : (row.baseUrl.trim() && !row.model.trim() ? "model" : "url");
  const move = (target: number) => {
    if (target === index) return;
    patch(({ endpointOrder }) => ({ endpointOrder: moveRow(endpointOrder, index, target) }));
    setSelectedIndex(target);
  };
  const remove = () => {
    const nextId = nextRowId.current++;
    patch(({ endpointOrder }) => ({ endpointOrder: removeRow(endpointOrder, row.rowId, nextId) }));
    setSelectedIndex(Math.max(0, Math.min(index, rows.length - 2)));
  };
  const customPromptVisible = customPromptOpen || active.systemPrompt.trim().length > 0;
  // Live preview of exactly what the model receives for replies, from the
  // draft (unsaved edits included) and the shared resolver the server uses.
  const effectivePrompt = resolveTranslationSystemPrompt(
    {
      translationSystemPrompt: active.systemPrompt,
      translationDomainContext: active.domainContext,
      translationExtraRules: active.extraRules,
    },
    // agent → you: the direction users read most.
    { source: active.agentLanguage.trim(), target: active.userLanguage.trim() },
  );

  return (
    <>
      <SettingsSection title={t("sectionLanguages")}>
        <SettingsCard key={`languages-${formKey}`}>
          <SettingsInput
            label={t("userLanguage")}
            hint={t("userLanguageHint")}
            initialValue={active.userLanguage}
            onChangeText={changeUserLanguage}
            disabled={settings.saving}
          />
          <SettingsInput
            label={t("agentLanguage")}
            hint={same ? t("sameLanguageHint") : t("agentLanguageHint")}
            initialValue={active.agentLanguage}
            onChangeText={changeAgentLanguage}
            disabled={settings.saving}
          />
          <SettingsSelect
            label={t("uiLanguage")}
            hint={t("uiLanguageHint")}
            value={active.uiLanguage}
            options={uiLanguageOptions}
            disabled={settings.saving}
            onValueChange={changeUiLanguage}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={t("endpointOrder")}
        trailing={test.trigger}
        info={<Text style={mutedStyle}>{t("endpointOrderHint")}</Text>}
      >
        {test.menu(active, index, ready.values.endpoints)}
        <View onLayout={event => test.setWide(event.nativeEvent.layout.width >= 600)}
          style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
          <View accessibilityRole="tablist" style={{ maxWidth: "100%", flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {rows.map((entry, rank) => {
              const selected = rank === index;
              const label = endpointLabel(entry, t("newEndpoint"));
              return (
                <Pressable
                  key={entry.rowId}
                  accessibilityRole="tab"
                  accessibilityLabel={[hasOrder && rank + 1, label, entry.enabled === false && t("endpointPaused"),
                    hasOrder && errors[rank] && t(errors[rank]!)].filter(Boolean).join(" ")}
                  aria-selected={selected}
                  accessibilityState={{ selected }}
                  disabled={settings.saving}
                  onPress={() => setSelectedIndex(rank)}
                  style={{
                    paddingVertical: 9, paddingHorizontal: 14, borderRadius: 9, maxWidth: "100%",
                    flexDirection: "row", gap: 6, alignItems: "center",
                    backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                    borderWidth: 1, borderColor: selected ? theme.colors.border : "transparent",
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{ flexShrink: 1, color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontWeight: selected ? "600" : "400" }}
                  >
                    {hasOrder ? `${rank + 1}  ${label}` : label}
                    {hasOrder && errors[rank] && <Text style={{ color: theme.colors.statusDanger }}> ●</Text>}
                  </Text>
                  {entry.enabled === false && (
                    <View accessible={false} style={{ flexDirection: "row", gap: 2, flexShrink: 0 }}>
                      {[0, 1].map(bar => (
                        <View key={bar} style={{ width: 3, height: 10, backgroundColor: theme.colors.statusWarning }} />
                      ))}
                    </View>
                  )}
                </Pressable>
              );
            })}
            {!empty && rows.length < MAX_ENDPOINTS && (
              <Pressable
                accessibilityRole="button"
                disabled={settings.saving}
                onPress={addEndpoint}
                style={{ paddingVertical: 9, paddingHorizontal: 12 }}
              >
                <Text style={{ color: theme.colors.foreground }}>＋ {t("addEndpoint")}</Text>
              </Pressable>
            )}
          </View>
          {hasOrder && (
            <View style={{ flexDirection: "row", alignItems: "center", marginLeft: "auto", gap: 8 }}>
              <Text style={mutedStyle}>{t("moveTo")}</Text>
              <View style={{ flexDirection: "row", backgroundColor: theme.colors.surface1,
                borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 3, gap: 2 }}>
                {rows.map((_, rank) => (
                  <Pressable
                    key={rank}
                    accessibilityRole="button"
                    accessibilityLabel={t("moveToRank", { n: rank + 1 })}
                    aria-pressed={index === rank}
                    accessibilityState={{ selected: index === rank }}
                    disabled={settings.saving}
                    onPress={() => move(rank)}
                    style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center",
                      backgroundColor: index === rank ? theme.colors.surface2 : "transparent", borderRadius: 7 }}
                  >
                    <Text style={{ color: index === rank ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontWeight: index === rank ? "700" : "400" }}>{rank + 1}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
          )}
        </View>
        {test.strip}
        {allEndpointsPaused(rows) && (
          <Text accessibilityRole="alert" style={{ color: theme.colors.statusWarning }}>{t("allEndpointsPaused")}</Text>
        )}
        <SettingsCard key={`endpoint-${formKey}-${active.revision}-${row.rowId}`}>
          {!empty && (
            <SettingsSwitch
              label={t("enableEndpoint")}
              hint={t("enableEndpointHint")}
              value={row.enabled !== false}
              onValueChange={enabled => editEndpoint(row, { enabled })}
              disabled={settings.saving}
            />
          )}
          <SettingsInput
            key="endpoint-name"
            label={t("endpointName")}
            placeholder={endpointLabel({ ...row, name: undefined }, t("newEndpoint"))}
            initialValue={row.name ?? ""}
            onChangeText={name => editEndpoint(row, { name })}
            disabled={settings.saving}
          />
          <SettingsSelect
            label={t("endpointProtocol")}
            hint={isGoogle ? t("nmtHint") : t("endpointProtocolHint")}
            value={row.protocol}
            options={protocolOptions}
            disabled={settings.saving}
            onValueChange={protocol => editEndpoint(row, { protocol })}
          />
          {isGoogle && (
            <SettingsSelect
              label={t("model")}
              hint={t(row.model === "nmt" ? "googleNmtHint" : "googleLlmHint")}
              value={row.model === "nmt" ? "nmt" : "translation-llm"}
              options={[
                { label: "NMT", value: "nmt" },
                { label: "Translation LLM", value: "translation-llm" },
              ]}
              disabled={settings.saving}
              onValueChange={value => {
                if (value === "nmt") editEndpoint(row, { model: "nmt" });
                else if (row.model === "nmt") editEndpoint(row, { model: row.lastLlmModel ?? translationLlmModel("") });
              }}
            />
          )}
          {isGoogle && row.model !== "nmt" && (
            <SettingsInput
              key="google-project"
              ref={errorTarget === "project" ? invalidField : undefined}
              label={t("googleProject")}
              hint="demo-project-123 · us-central1"
              initialValue={translationLlmProject(row.model)}
              onChangeText={project => editEndpoint(row, { model: translationLlmModel(project) })}
              disabled={settings.saving}
            />
          )}
          {!isGoogle && (
            <SettingsInput
              ref={errorTarget === "url" ? invalidField : undefined}
              label={t("endpointUrl")}
              hint={showAiStudioExample
                ? `${t("endpointUrlHint")}\nGoogle AI Studio · ${AI_STUDIO_URL}`
                : t("endpointUrlHint")}
              initialValue={row.baseUrl}
              onChangeText={baseUrl => editEndpoint(row, { baseUrl })}
              disabled={settings.saving}
            />
          )}
          {!isGoogle && (
            <SettingsInput
              ref={errorTarget === "model" ? invalidField : undefined}
              label={t("model")}
              hint={showAiStudioExample ? "Google AI Studio · gemini-helium" : undefined}
              initialValue={row.model}
              onChangeText={model => editEndpoint(row, { model })}
              disabled={settings.saving}
            />
          )}
          <SettingsInput
            key={`key-${row.keyVersion}`}
            ref={errorTarget === "key" ? invalidField : undefined}
            label={t("apiKey")}
            hint={isGoogle ? t("googleApiKeyHint")
              : isAiStudio ? "Google AI Studio · Gemini API Key" : t("apiKeyHint")}
            initialValue={row.apiKey}
            onChangeText={apiKey => editEndpoint(row, { apiKey })}
            disabled={settings.saving}
            secureTextEntry
          />
          {caps.custom && row.baseUrl.trim() !== "" && (
            <SettingsAction
              label={t("endpointOptions")}
              actionLabel={t(showOptions ? "hide" : "show")}
              onPress={() => setAdvancedRow(showOptions ? null : row.rowId)}
              disabled={settings.saving}
            />
          )}
          {caps.fast && showOptions && (
            <SettingsSwitch
              label={t(caps.custom ? "endpointFastMode" : "endpointFastRecommended")}
              hint={t("endpointFastModeHint")}
              value={row.fastMode ?? false}
              onValueChange={fastMode => editEndpoint(row, { fastMode })}
              disabled={settings.saving}
            />
          )}
          {caps.reasoning && showOptions && (
            <SettingsSelect
              label={t("reasoningEffort")}
              hint={t("reasoningEffortHint")}
              value={row.reasoningEffort ?? "default"}
              options={[
                { label: t("effortDefault"), value: "default" },
                { label: t("effortNone"), value: "none" },
                { label: t("effortMinimal"), value: "minimal" },
                { label: t("effortLow"), value: "low" },
                { label: t("effortMedium"), value: "medium" },
                { label: t("effortHigh"), value: "high" },
              ]}
              disabled={settings.saving}
              onValueChange={reasoningEffort => editEndpoint(row, { reasoningEffort })}
            />
          )}
          {!empty && (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between",
              flexWrap: "wrap", gap: 8, paddingHorizontal: 16, paddingVertical: 8 }}>
              <Pressable accessibilityRole="button" disabled={settings.saving} onPress={remove}
                accessibilityLabel={t("removeEndpoint") + " " + endpointLabel(row, t("newEndpoint"))}
                style={{ paddingVertical: 10 }}>
                <Text style={{ color: theme.colors.statusDanger }}>{t("removeEndpoint")}</Text>
              </Pressable>
              {test.currentTrigger}
            </View>
          )}
          {!same && !supportsLanguagePair(row, { source: active.userLanguage, target: active.agentLanguage }) && (
            <Text style={[mutedStyle, { paddingHorizontal: 16, paddingVertical: 10 }]}>{t("regionSkipped")}</Text>
          )}
          {empty && ready.values.endpoints.length > 0 && (
            <Text style={[mutedStyle, { paddingHorizontal: 16, paddingVertical: 10 }]}>{t("removeLastHint")}</Text>
          )}
          {!empty && selectedError && (hasOrder || draftError || ready.values.endpoints.length > 0) && (
            <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{t(selectedError)}</Text>
          )}
        </SettingsCard>
        {test.menu(active, index, ready.values.endpoints, true)}
        {test.currentStrip}
        <SettingsCard key={`timeout-${formKey}-${active.revision}`}>
          <SettingsInput
            label={t("translationTimeout")}
            hint={t("translationTimeoutHint")}
            initialValue={active.timeoutText}
            onChangeText={changeTimeout}
            disabled={settings.saving}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("sectionScope")} info={sectionInfo}>
        <SettingsCard>
          <SettingsSwitch
            label={t("translatePrompts")}
            hint={t("translatePromptsHint")}
            value={active.translatePrompts}
            onValueChange={togglePrompts}
            disabled={settings.saving || same}
          />
          <SettingsSwitch
            label={t("claudeHiddenTranslation")}
            hint={t("claudeHiddenTranslationHint")}
            value={active.claudePromptTranslationOptIn}
            onValueChange={toggleClaudeHiddenTranslation}
            disabled={settings.saving || same || !active.translatePrompts || !active.translationContextEnabled}
          />
          <SettingsSwitch
            label={t("translateResponses")}
            hint={t("translateResponsesHint")}
            value={active.translateResponses}
            onValueChange={toggleResponses}
            disabled={settings.saving || same}
          />
          <SettingsSwitch
            label={t("translateReasoning")}
            hint={t("translateReasoningHint")}
            value={active.translateReasoning}
            onValueChange={toggleReasoning}
            disabled={settings.saving || same || !active.translateResponses}
          />
          <SettingsSwitch
            label={t("translateNotifications")}
            hint={t("translateNotificationsHint")}
            value={active.translateNotifications}
            onValueChange={toggleNotifications}
            disabled={settings.saving || same}
          />
          <SettingsSwitch
            label={t("translateAllTimelines")}
            hint={t("translateAllTimelinesHint")}
            value={active.translateAllTimelines}
            onValueChange={toggleAllTimelines}
            disabled={settings.saving || same}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("sectionInstructions")} info={instructionsInfo}>
        <SettingsCard>
          <SettingsRow label={t("extraRules")} hint={t("extraRulesHint")}>
            <TextInput
              accessibilityLabel={t("extraRules")}
              value={active.extraRules}
              onChangeText={changeExtraRules}
              editable={!settings.saving}
              multiline
              placeholder={t("extraRulesPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={promptInputStyle}
            />
          </SettingsRow>
          <SettingsRow label={t("domainContext")} hint={t("domainContextHint")}>
            <TextInput
              accessibilityLabel={t("domainContext")}
              value={active.domainContext}
              onChangeText={changeDomainContext}
              editable={!settings.saving}
              multiline
              placeholder={t("domainContextPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={promptInputStyle}
            />
          </SettingsRow>
          <SettingsAction
            label={t("promptPreview")}
            hint={t("promptPreviewHint")}
            actionLabel={promptPreviewOpen ? t("hide") : t("show")}
            onPress={togglePromptPreview}
          />
          {promptPreviewOpen ? (
            <Text selectable style={promptPreviewStyle}>
              {effectivePrompt}
            </Text>
          ) : null}
          {customPromptVisible ? (
            <>
              <SettingsRow label={t("systemPrompt")} hint={t("systemPromptHint")}>
                <TextInput
                  accessibilityLabel={t("systemPrompt")}
                  value={active.systemPrompt}
                  onChangeText={changeSystemPrompt}
                  editable={!settings.saving}
                  multiline
                  placeholder={t("systemPromptPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={promptInputStyle}
                />
              </SettingsRow>
              <SettingsAction
                label={t("useBuiltInPrompt")}
                hint={t("useBuiltInPromptHint")}
                actionLabel={t("revert")}
                disabled={settings.saving}
                onPress={revertToBuiltInPrompt}
              />
            </>
          ) : (
            <SettingsAction
              label={t("customizePrompt")}
              hint={t("customizePromptHint")}
              actionLabel={t("customize")}
              disabled={settings.saving}
              onPress={openCustomPrompt}
            />
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("sectionContext")}>
        <SettingsCard key={`context-${formKey}`}>
          <SettingsSwitch
            label={t("translationContext")}
            hint={t("translationContextHint")}
            value={active.translationContextEnabled}
            onValueChange={toggleContext}
            disabled={settings.saving}
          />
          {active.translationContextEnabled && (
            <SettingsAction
              label={t("contextOptions")}
              actionLabel={t(contextOpen ? "hide" : "show")}
              onPress={() => setContextOpen(open => !open)}
              disabled={settings.saving}
            />
          )}
          {active.translationContextEnabled && contextOpen && (
            <>
              <SettingsInput
                label={t("contextIdleMinutes")}
                hint={t("contextIdleHint")}
                initialValue={active.contextIdleText}
                onChangeText={changeContextIdle}
                disabled={settings.saving}
              />
              <SettingsInput
                label={t("contextMaxChars")}
                hint={t("contextMaxCharsHint")}
                initialValue={active.contextMaxCharsText}
                onChangeText={changeContextMaxChars}
                disabled={settings.saving}
              />
            </>
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("sectionAgents")} info={agentsInfo}>
        <SettingsCard key={`agents-${formKey}`}>
          {providersQuery.isPending ? (
            <Text style={mutedStyle}>{t("loadingProviders")}</Text>
          ) : null}
          {providersQuery.isError ? (
            <Text style={mutedStyle} accessibilityRole="alert">
              {t("providersLoadError", {
                error:
                  providersQuery.error instanceof Error
                    ? providersQuery.error.message
                    : t("providersLoadFailed"),
              })}
            </Text>
          ) : null}
          {providerOptions.length > 0 ? (
            <SettingsSelect
              label={t("innerAgentPicker")}
              hint={t("innerAgentPickerHint")}
              value={pickedProvider}
              options={providerOptions}
              disabled={settings.saving || providersQuery.isPending}
              onValueChange={pickProvider}
            />
          ) : null}
          {pickerNote !== null ? <Text style={mutedStyle}>{pickerNote}</Text> : null}
          <SettingsAction
            label={t("refreshProviders")}
            actionLabel={t("refresh")}
            disabled={providersQuery.isFetching}
            onPress={providersQuery.refetch}
          />
          {/* Uncontrolled input: remount when the picker fills the command,
              or the field would keep showing (and re-saving) the old text. */}
          <SettingsInput
            key={`command-${pickerFillCount}`}
            label={t("innerAgentCommand")}
            hint={t("innerAgentCommandHint")}
            initialValue={active.commandText}
            onChangeText={changeCommand}
            disabled={settings.saving}
          />
          <SettingsInput
            label={t("claudeExecutable")}
            hint={t("claudeExecutableHint")}
            initialValue={active.claudeExecutablePath}
            onChangeText={changeClaudePath}
            disabled={settings.saving}
          />
          <SettingsInput
            label={t("claudeConfigDir")}
            hint={t("claudeConfigDirHint")}
            initialValue={active.claudeConfigDir}
            onChangeText={changeClaudeConfigDir}
            disabled={settings.saving}
          />
          <SettingsInput
            label={t("codexExecutable")}
            hint={t("codexExecutableHint")}
            initialValue={active.codexExecutablePath}
            onChangeText={changeCodexPath}
            disabled={settings.saving}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsCard>
        <SettingsAction
          label={t("saveSettings")}
          actionLabel={t("save")}
          disabled={settings.saving}
          onPress={save}
          error={draftError ?? settings.saveError}
        />
        {draft !== null ? (
          <SettingsAction
            label={t("discardChanges")}
            actionLabel={t("discard")}
            disabled={settings.saving}
            onPress={discard}
          />
        ) : null}
      </SettingsCard>
    </>
  );
}
