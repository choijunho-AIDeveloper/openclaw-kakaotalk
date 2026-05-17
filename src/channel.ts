import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createChatChannelPlugin,
  type ChannelPlugin,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/channel-core";
import { createPairingPrefixStripper } from "openclaw/plugin-sdk/channel-pairing";
import { createRestrictSendersChannelSecurity } from "openclaw/plugin-sdk/channel-policy";
import { createEmptyChannelDirectoryAdapter } from "openclaw/plugin-sdk/directory-runtime";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/setup";
import {
  buildTokenChannelStatusSummary,
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "openclaw/plugin-sdk/status-helpers";
import { registerPluginHttpRoute } from "openclaw/plugin-sdk/webhook-ingress";
import { z } from "zod";
import { getKakaoRuntime } from "./runtime.js";
import type {
  KakaoConfig,
  KakaoSkillRequest,
  KakaoSkillResponse,
  ResolvedKakaoAccount,
} from "./types.js";

const KAKAO_PREFIX = /^kakao:(?:user:)?/i;
const DEFAULT_WEBHOOK_PATH = "/kakao/skill";
const DEFAULT_CALLBACK_TIMEOUT_MS = 50_000;
const KAKAO_TEXT_CHUNK_LIMIT = 1000;

export const KakaoConfigSchema = z.object({
  enabled: z.boolean().optional(),
  name: z.string().optional(),
  webhookPath: z.string().default(DEFAULT_WEBHOOK_PATH),
  botId: z.string().optional(),
  useCallback: z.boolean().default(true),
  callbackTimeoutMs: z.number().default(DEFAULT_CALLBACK_TIMEOUT_MS),
  dmPolicy: z.enum(["open", "pairing", "allowlist"]).default("pairing"),
  allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
  groupPolicy: z.enum(["open", "restrict-senders"]).optional(),
  groupAllowFrom: z.array(z.union([z.string(), z.number()])).optional(),
  accounts: z
    .record(
      z.string(),
      z.object({
        enabled: z.boolean().optional(),
        name: z.string().optional(),
        webhookPath: z.string().optional(),
        botId: z.string().optional(),
        useCallback: z.boolean().optional(),
        callbackTimeoutMs: z.number().optional(),
        dmPolicy: z.enum(["open", "pairing", "allowlist"]).optional(),
        allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
        groupPolicy: z.enum(["open", "restrict-senders"]).optional(),
        groupAllowFrom: z.array(z.union([z.string(), z.number()])).optional(),
      }),
    )
    .optional(),
});

function readKakaoConfig(cfg: OpenClawConfig): KakaoConfig | undefined {
  return (cfg.channels as Record<string, unknown> | undefined)?.kakao as
    | KakaoConfig
    | undefined;
}

function listKakaoAccountIds(cfg: OpenClawConfig): string[] {
  const kakao = readKakaoConfig(cfg);
  if (!kakao) return [];
  const ids: string[] = [];
  if (kakao.enabled !== false) {
    ids.push(DEFAULT_ACCOUNT_ID);
  }
  if (kakao.accounts) {
    for (const id of Object.keys(kakao.accounts)) {
      if (!ids.includes(id)) {
        ids.push(id);
      }
    }
  }
  return ids;
}

function resolveKakaoAccount(
  cfg: OpenClawConfig,
  accountId?: string | null,
): ResolvedKakaoAccount {
  const kakao = (readKakaoConfig(cfg) ?? {}) as KakaoConfig;
  const resolvedAccountId = accountId ?? DEFAULT_ACCOUNT_ID;

  if (resolvedAccountId === DEFAULT_ACCOUNT_ID) {
    return {
      accountId: DEFAULT_ACCOUNT_ID,
      name: kakao.name,
      enabled: kakao.enabled !== false,
      webhookPath: kakao.webhookPath ?? DEFAULT_WEBHOOK_PATH,
      botId: kakao.botId,
      useCallback: kakao.useCallback ?? true,
      callbackTimeoutMs: kakao.callbackTimeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS,
      config: kakao,
    };
  }

  const accountConfig = kakao.accounts?.[resolvedAccountId] ?? {};
  return {
    accountId: resolvedAccountId,
    name: accountConfig.name ?? kakao.name,
    enabled: accountConfig.enabled !== false,
    webhookPath:
      accountConfig.webhookPath ?? `/kakao/skill/${resolvedAccountId}`,
    botId: accountConfig.botId ?? kakao.botId,
    useCallback: accountConfig.useCallback ?? kakao.useCallback ?? true,
    callbackTimeoutMs:
      accountConfig.callbackTimeoutMs ??
      kakao.callbackTimeoutMs ??
      DEFAULT_CALLBACK_TIMEOUT_MS,
    config: { ...kakao, ...accountConfig },
  };
}

function setAccountEnabled(params: {
  cfg: OpenClawConfig;
  accountId: string;
  enabled: boolean;
}): OpenClawConfig {
  const kakao = (readKakaoConfig(params.cfg) ?? {}) as KakaoConfig;
  if (params.accountId === DEFAULT_ACCOUNT_ID) {
    return {
      ...params.cfg,
      channels: {
        ...params.cfg.channels,
        kakao: { ...kakao, enabled: params.enabled },
      },
    };
  }
  return {
    ...params.cfg,
    channels: {
      ...params.cfg.channels,
      kakao: {
        ...kakao,
        accounts: {
          ...kakao.accounts,
          [params.accountId]: {
            ...kakao.accounts?.[params.accountId],
            enabled: params.enabled,
          },
        },
      },
    },
  };
}

function deleteAccount(params: {
  cfg: OpenClawConfig;
  accountId: string;
}): OpenClawConfig {
  const kakao = (readKakaoConfig(params.cfg) ?? {}) as KakaoConfig;
  if (params.accountId === DEFAULT_ACCOUNT_ID) {
    const next: KakaoConfig = { ...kakao };
    delete next.webhookPath;
    delete next.botId;
    return {
      ...params.cfg,
      channels: { ...params.cfg.channels, kakao: next },
    };
  }
  const accounts = { ...kakao.accounts };
  delete accounts[params.accountId];
  return {
    ...params.cfg,
    channels: {
      ...params.cfg.channels,
      kakao: {
        ...kakao,
        accounts: Object.keys(accounts).length > 0 ? accounts : undefined,
      },
    },
  };
}

function createSimpleTextResponse(text: string): KakaoSkillResponse {
  return {
    version: "2.0",
    template: { outputs: [{ simpleText: { text } }] },
  };
}

function createCallbackWaitResponse(waitMessage?: string): KakaoSkillResponse {
  return {
    version: "2.0",
    useCallback: true,
    ...(waitMessage ? { data: { text: waitMessage } } : {}),
  };
}

async function sendCallbackResponse(
  callbackUrl: string,
  response: KakaoSkillResponse,
): Promise<{ success: boolean; taskId?: string; error?: string }> {
  try {
    const res = await fetch(callbackUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(response),
    });
    if (!res.ok) {
      return { success: false, error: `HTTP ${res.status}` };
    }
    const result = (await res.json()) as {
      taskId: string;
      status: string;
      message: string;
    };
    return {
      success: result.status === "SUCCESS",
      taskId: result.taskId,
      error: result.status !== "SUCCESS" ? result.message : undefined,
    };
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

async function readWebhookBody(req: IncomingMessage): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let data = "";
    req.on("data", (chunk: Buffer) => {
      data += chunk.toString();
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function buildKakaoSessionKey(userKey: string): string {
  return `agent:main:kakao:direct:${userKey.toLowerCase()}`;
}

async function dispatchKakaoReply(params: {
  userKey: string;
  utterance: string;
  cfg: OpenClawConfig;
  account: ResolvedKakaoAccount;
  log?: {
    info?: (msg: string) => void;
    error?: (msg: string) => void;
  };
}): Promise<string> {
  const runtime = getKakaoRuntime();
  let responseText = "";

  const sessionKey = buildKakaoSessionKey(params.userKey);
  const ctxPayload = {
    Body: params.utterance,
    From: params.userKey,
    SenderId: params.userKey,
    SessionKey: sessionKey,
    AccountId: params.account.accountId,
    ChatType: "direct",
    Timestamp: Date.now(),
  };

  const result = await runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
    // dispatchReply's ctx type is internal MsgContext; mirror its shape.
    // oxlint-disable-next-line typescript/no-explicit-any
    ctx: ctxPayload as any,
    cfg: params.cfg,
    dispatcherOptions: {
      // Kakao replies travel back via the inbound callbackUrl, not via a
      // channel push API. Override beforeDeliver to a pass-through so the
      // default message-sending pipeline does not enqueue an outbound send.
      // oxlint-disable-next-line typescript/no-explicit-any
      beforeDeliver: (async (payload: any) => payload) as any,
      deliver: async (payload) => {
        if (payload.text && !responseText) {
          responseText = payload.text;
        }
      },
      onError: (err: unknown) => {
        params.log?.error?.(
          `[${params.account.accountId}] reply error: ${String(err)}`,
        );
      },
    },
  });

  params.log?.info?.(
    `[${params.account.accountId}] dispatch result: ${JSON.stringify({
      sessionKey,
      hasText: Boolean(responseText),
      textLen: responseText.length,
      // oxlint-disable-next-line typescript/no-explicit-any
      resultKeys: result ? Object.keys(result as any) : [],
    })}`,
  );

  return responseText;
}

function resetKakaoSession(userKey: string): boolean {
  const sessionsDir = `${process.env.HOME ?? "/root"}/.openclaw/agents/main/sessions`;
  const indexPath = `${sessionsDir}/sessions.json`;
  const sessionKey = buildKakaoSessionKey(userKey);
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("node:fs") as typeof import("node:fs");
    if (!fs.existsSync(indexPath)) return false;
    const raw = fs.readFileSync(indexPath, "utf8");
    const index = JSON.parse(raw) as Record<string, { sessionId?: string }>;
    const entry = index[sessionKey];
    if (!entry?.sessionId) return false;
    const transcriptPath = `${sessionsDir}/${entry.sessionId}.jsonl`;
    if (fs.existsSync(transcriptPath)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      fs.renameSync(transcriptPath, `${transcriptPath}.reset.${stamp}`);
    }
    delete index[sessionKey];
    fs.writeFileSync(indexPath, JSON.stringify(index, null, 2));
    return true;
  } catch {
    return false;
  }
}

const kakaoSecurityAdapter = createRestrictSendersChannelSecurity<ResolvedKakaoAccount>({
  channelKey: "kakao",
  resolveDmPolicy: (account) => account.config.dmPolicy,
  resolveDmAllowFrom: (account) => account.config.allowFrom,
  resolveGroupPolicy: () => undefined,
  surface: "Kakao groups",
  openScope: "any sender",
  groupPolicyPath: "channels.kakao.groupPolicy",
  groupAllowFromPath: "channels.kakao.groupAllowFrom",
  policyPathSuffix: "dmPolicy",
  approveHint: "openclaw pairing approve kakao <code>",
  normalizeDmEntry: (raw) => raw.replace(KAKAO_PREFIX, ""),
});

const kakaoStatusAdapter = createComputedAccountStatusAdapter<ResolvedKakaoAccount>({
  defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID),
  buildChannelSummary: ({ snapshot }) => buildTokenChannelStatusSummary(snapshot),
  resolveAccountSnapshot: ({ account }) => ({
    accountId: account.accountId,
    name: account.name,
    enabled: account.enabled,
    configured: Boolean(account.webhookPath),
    extra: {
      mode: "webhook",
      webhookPath: account.webhookPath,
    },
  }),
});

export const kakaoPlugin: ChannelPlugin<ResolvedKakaoAccount> = createChatChannelPlugin({
  base: {
    id: "kakao",
    meta: {
      id: "kakao",
      label: "카카오톡",
      selectionLabel: "카카오톡 채널 (챗봇)",
      detailLabel: "카카오톡 채널 봇",
      docsPath: "/channels/kakao",
      docsLabel: "kakao",
      blurb: "카카오톡 채널 챗봇 webhook을 통한 AI 메시징",
      systemImage: "message.fill",
      quickstartAllowFrom: true,
      order: 80,
    },
    capabilities: {
      chatTypes: ["direct"],
      reactions: false,
      threads: false,
      media: true,
      nativeCommands: false,
      blockStreaming: true,
    },
    reload: { configPrefixes: ["channels.kakao"] },
    // configSchema field is declared via zod externally; structured schema
    // would require buildChannelConfigSchema. Keep this optional surface off
    // for now — runtime parse happens in the gateway handler.
    config: {
      listAccountIds: (cfg) => listKakaoAccountIds(cfg),
      resolveAccount: (cfg, accountId) => resolveKakaoAccount(cfg, accountId),
      defaultAccountId: () => DEFAULT_ACCOUNT_ID,
      setAccountEnabled,
      deleteAccount,
      isConfigured: (account) => Boolean(account.webhookPath),
      describeAccount: (account) => ({
        accountId: account.accountId,
        name: account.name,
        enabled: account.enabled,
        configured: Boolean(account.webhookPath),
      }),
      resolveAllowFrom: ({ cfg, accountId }) => {
        const account = resolveKakaoAccount(cfg, accountId);
        return account.config.allowFrom ?? [];
      },
      formatAllowFrom: ({ allowFrom }) =>
        allowFrom
          .map((entry) => String(entry).trim())
          .filter(Boolean)
          .map((entry) => entry.replace(KAKAO_PREFIX, "")),
    },
    setup: {
      resolveAccountId: ({ accountId }) => accountId ?? DEFAULT_ACCOUNT_ID,
      applyAccountName: ({ cfg, accountId, name }) => {
        const kakao = (readKakaoConfig(cfg) ?? {}) as KakaoConfig;
        if (accountId === DEFAULT_ACCOUNT_ID) {
          return {
            ...cfg,
            channels: {
              ...cfg.channels,
              kakao: { ...kakao, ...(name ? { name } : {}) },
            },
          };
        }
        return {
          ...cfg,
          channels: {
            ...cfg.channels,
            kakao: {
              ...kakao,
              accounts: {
                ...kakao.accounts,
                [accountId]: {
                  ...kakao.accounts?.[accountId],
                  ...(name ? { name } : {}),
                },
              },
            },
          },
        };
      },
      validateInput: ({ input }) => {
        const typed = input as { webhookPath?: string };
        if (!typed.webhookPath) {
          return "Kakao requires webhookPath configuration.";
        }
        return null;
      },
      applyAccountConfig: ({ cfg, accountId, input }) => {
        const typed = input as {
          name?: string;
          webhookPath?: string;
          botId?: string;
          useCallback?: boolean;
        };
        const kakao = (readKakaoConfig(cfg) ?? {}) as KakaoConfig;
        const patch = {
          enabled: true,
          ...(typed.name ? { name: typed.name } : {}),
          ...(typed.webhookPath ? { webhookPath: typed.webhookPath } : {}),
          ...(typed.botId ? { botId: typed.botId } : {}),
          ...(typed.useCallback !== undefined
            ? { useCallback: typed.useCallback }
            : {}),
        };
        if (accountId === DEFAULT_ACCOUNT_ID) {
          return {
            ...cfg,
            channels: { ...cfg.channels, kakao: { ...kakao, ...patch } },
          };
        }
        return {
          ...cfg,
          channels: {
            ...cfg.channels,
            kakao: {
              ...kakao,
              enabled: true,
              accounts: {
                ...kakao.accounts,
                [accountId]: {
                  ...kakao.accounts?.[accountId],
                  ...patch,
                },
              },
            },
          },
        };
      },
    },
    status: kakaoStatusAdapter,
    directory: createEmptyChannelDirectoryAdapter(),
    messaging: {
      targetPrefixes: ["kakao"],
      normalizeTarget: (target) => {
        const trimmed = target.trim();
        if (!trimmed) return undefined;
        return trimmed.replace(KAKAO_PREFIX, "");
      },
      targetResolver: {
        looksLikeId: (id) => {
          const trimmed = id?.trim();
          return Boolean(trimmed && trimmed.length > 0);
        },
        hint: "<botUserKey>",
      },
    },
    gateway: {
      startAccount: async (ctx) => {
        const account = ctx.account;
        const webhookPath = account.webhookPath || DEFAULT_WEBHOOK_PATH;

        ctx.log?.info?.(`[${account.accountId}] starting Kakao provider`);
        ctx.log?.info?.(`[${account.accountId}] webhook path: ${webhookPath}`);
        ctx.log?.info?.(
          `[${account.accountId}] callback mode: ${
            account.useCallback ? "enabled" : "disabled"
          }`,
        );

        const unregister = registerPluginHttpRoute({
          path: webhookPath,
          auth: "plugin",
          match: "exact",
          pluginId: "kakao",
          source: "kakao-skill-webhook",
          accountId: account.accountId,
          replaceExisting: true,
          handler: async (req: IncomingMessage, res: ServerResponse) => {
            try {
              const body = JSON.parse(
                await readWebhookBody(req),
              ) as KakaoSkillRequest;
              const props = body.userRequest.user.properties;
              const userKey =
                props.botUserKey ?? props.plusfriendUserKey ?? body.userRequest.user.id;
              const utterance = body.userRequest.utterance;
              const callbackUrl = body.userRequest.callbackUrl;

              ctx.log?.info?.(
                `[${account.accountId}] received: "${utterance}" from ${userKey} (callbackUrl=${
                  callbackUrl ? "present" : "MISSING"
                }, useCallback=${account.useCallback})`,
              );

              const trimmed = utterance.trim();
              if (trimmed === "/new" || trimmed === "/reset") {
                const ok = resetKakaoSession(userKey);
                const msg = ok
                  ? "✨ 대화를 새로 시작했어요. 무엇을 도와드릴까요?"
                  : "이미 새 대화 상태예요. 무엇을 도와드릴까요?";
                ctx.log?.info?.(
                  `[${account.accountId}] session reset for ${userKey} (cleared=${ok})`,
                );
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify(createSimpleTextResponse(msg)));
                return;
              }

              if (account.useCallback && callbackUrl) {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify(
                    createCallbackWaitResponse("잠시만 기다려주세요... 🤔"),
                  ),
                );

                dispatchKakaoReply({
                  userKey,
                  utterance,
                  cfg: ctx.cfg,
                  account,
                  log: ctx.log,
                })
                  .then(async (text) => {
                    if (!text) {
                      ctx.log?.info?.(
                        `[${account.accountId}] no response generated`,
                      );
                      return;
                    }
                    const result = await sendCallbackResponse(
                      callbackUrl,
                      createSimpleTextResponse(text),
                    );
                    if (result.success) {
                      ctx.log?.info?.(
                        `[${account.accountId}] callback sent: ${result.taskId ?? "(no task id)"}`,
                      );
                    } else {
                      ctx.log?.error?.(
                        `[${account.accountId}] callback failed: ${result.error ?? "unknown"}`,
                      );
                    }
                  })
                  .catch(async (err: unknown) => {
                    ctx.log?.error?.(
                      `[${account.accountId}] dispatch error: ${String(err)}`,
                    );
                    await sendCallbackResponse(
                      callbackUrl,
                      createSimpleTextResponse(
                        "죄송합니다. 응답 생성 중 오류가 발생했습니다.",
                      ),
                    );
                  });
                return;
              }

              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify(createSimpleTextResponse(`받은 메시지: ${utterance}`)),
              );
            } catch (err) {
              ctx.log?.error?.(
                `[${account.accountId}] webhook error: ${String(err)}`,
              );
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify(createSimpleTextResponse("오류가 발생했습니다.")),
              );
            }
          },
        });

        ctx.log?.info?.(
          `[${account.accountId}] Kakao webhook registered at ${webhookPath}`,
        );

        await new Promise<void>((resolve) => {
          const stop = () => {
            ctx.log?.info?.(
              `[${account.accountId}] stopping Kakao provider`,
            );
            unregister();
            resolve();
          };
          if (ctx.abortSignal.aborted) {
            stop();
            return;
          }
          ctx.abortSignal.addEventListener("abort", stop, { once: true });
        });
      },
      logoutAccount: async ({ accountId, cfg }) => {
        const kakao = (readKakaoConfig(cfg) ?? {}) as KakaoConfig;
        const next = { ...kakao };
        let cleared = false;

        if (accountId === DEFAULT_ACCOUNT_ID) {
          if (next.webhookPath || next.botId) {
            delete next.webhookPath;
            delete next.botId;
            cleared = true;
          }
        } else if (next.accounts?.[accountId]) {
          const accounts = { ...next.accounts };
          delete accounts[accountId];
          next.accounts =
            Object.keys(accounts).length > 0 ? accounts : undefined;
          cleared = true;
        }

        return { cleared, loggedOut: cleared };
      },
    },
  },
  pairing: {
    text: {
      idLabel: "kakaoBotUserKey",
      message: "OpenClaw: 접근이 승인되었습니다.",
      normalizeAllowEntry: createPairingPrefixStripper(KAKAO_PREFIX),
      notify: async ({ id }) => {
        if (getKakaoRuntime().logging.shouldLogVerbose()) {
          // eslint-disable-next-line no-console
          console.log(
            `kakao: user ${id} approved (no push notification available)`,
          );
        }
      },
    },
  },
  security: kakaoSecurityAdapter,
  outbound: {
    deliveryMode: "direct",
    textChunkLimit: KAKAO_TEXT_CHUNK_LIMIT,
    chunker: (text, limit) => {
      const chunks: string[] = [];
      let remaining = text;
      while (remaining.length > 0) {
        chunks.push(remaining.slice(0, limit));
        remaining = remaining.slice(limit);
      }
      return chunks;
    },
    sendPayload: async ({ to }) => {
      if (getKakaoRuntime().logging.shouldLogVerbose()) {
        // eslint-disable-next-line no-console
        console.log(
          `kakao: outbound message to ${to} - push not supported, use skill callback`,
        );
      }
      return {
        messageId: `kakao-${Date.now()}`,
        chatId: to,
        channel: "kakao",
      };
    },
  },
});
