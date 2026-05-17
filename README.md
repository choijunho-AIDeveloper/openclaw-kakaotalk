# @openclaw/kakao

OpenClaw 카카오톡 채널 플러그인

카카오톡 채널 챗봇을 OpenClaw에 연동하여 AI 기반 자동 응답을 제공합니다.

> **버전**: 0.2.0
> **호환 OpenClaw 버전**: `>=2026.5.12`
> **Plugin API**: `>=2026.5.12`

## 기능

- 카카오 챗봇 스킬 서버 webhook 수신
- AI 챗봇 콜백 모드 지원 (5초 타임아웃 우회)
- 다중 계정(멀티 봇) 지원 (`accounts`)
- DM 정책 (`open` / `pairing` / `allowlist`)
- 그룹 정책 (`open` / `restrict-senders`) 및 발신자 화이트리스트
- `openclaw.plugin.json`을 통한 채널 설정 스키마 노출 (OpenClaw UI 자동 생성)

## 설치

```bash
# npm으로 설치
openclaw plugins install @openclaw/kakao

# 또는 로컬 경로로 설치
openclaw plugins install /path/to/openclaw-kakao-plugin
```

## 설정

`openclaw.json`에 다음 설정 추가:

```json
{
  "channels": {
    "kakao": {
      "enabled": true,
      "webhookPath": "/kakao/skill",
      "useCallback": true,
      "callbackTimeoutMs": 50000,
      "dmPolicy": "pairing"
    }
  }
}
```

### 설정 옵션

| 옵션 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `enabled` | boolean | `true` | 플러그인 활성화 |
| `webhookPath` | string | `/kakao/skill` | 스킬 서버 webhook 경로 |
| `useCallback` | boolean | `true` | AI 챗봇 콜백 모드 사용 |
| `callbackTimeoutMs` | number | `50000` | 콜백 타임아웃 (ms) |
| `dmPolicy` | string | `"pairing"` | DM 정책 (`open` / `pairing` / `allowlist`) |
| `allowFrom` | (string \| number)[] | `[]` | 허용된 사용자 목록 |
| `groupPolicy` | string | - | 그룹 정책 (`open` / `restrict-senders`) |
| `groupAllowFrom` | (string \| number)[] | `[]` | 그룹 발신자 화이트리스트 |
| `botId` | string | - | 카카오 봇 ID |
| `accounts` | object | - | 멀티 봇 계정 설정 (키별 위 옵션 동일) |

### 멀티 계정 예시

```json
{
  "channels": {
    "kakao": {
      "enabled": true,
      "accounts": {
        "main": {
          "webhookPath": "/kakao/main/skill",
          "botId": "main-bot",
          "dmPolicy": "pairing"
        },
        "support": {
          "webhookPath": "/kakao/support/skill",
          "botId": "support-bot",
          "dmPolicy": "allowlist",
          "allowFrom": ["user-1", "user-2"]
        }
      }
    }
  }
}
```

## 카카오 챗봇 설정

1. [카카오 비즈니스](https://business.kakao.com)에서 챗봇 생성
2. [챗봇 관리자센터](https://chatbot.kakao.com)에서 스킬 등록
3. 스킬 URL에 OpenClaw webhook 주소 입력:
   - 예: `https://your-domain.com/kakao/skill`
4. AI 챗봇 전환 신청 (콜백 기능 사용 시)

### AI 챗봇 콜백 설정

카카오 챗봇의 기본 응답 타임아웃은 5초입니다. Claude 응답은 일반적으로 10-30초 걸리므로, **콜백 모드**를 사용해야 합니다.

1. 챗봇 관리자센터 > 설정 > AI 챗봇 관리에서 전환 신청
2. 승인 후 블록 설정에서 콜백 API 활성화
3. 기본 응답 메시지 설정 (예: "생각 중이에요...")

## 외부 노출

OpenClaw gateway를 외부에서 접근 가능하게 해야 합니다:

### Tailscale Funnel

```bash
openclaw gateway --tailscale funnel
```

### Cloudflare Tunnel

```bash
cloudflared tunnel --url http://localhost:19000
```

### ngrok (개발용)

```bash
ngrok http 19000
```

## 아키텍처

```
┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│  카카오 서버  │────▶│   OpenClaw   │────▶│    Claude    │
│              │     │   Gateway    │     │              │
└──────────────┘     └──────────────┘     └──────────────┘
        ▲                   │
        │                   │
        └───────────────────┘
           callbackUrl 응답
```

## 개발

```bash
npm install
npm run build        # dist/ 빌드
npm run dev          # tsc --watch
npm run typecheck    # 타입 체크만 수행
```

## 제한 사항

- 카카오톡 채널은 **푸시 메시지**를 직접 보낼 수 없음 (스킬 응답만 가능)
- 그룹 채팅 지원 안 함 (1:1 채팅만)
- 미디어 업로드 제한적 (이미지 URL만 지원)

## 변경 이력

### 0.2.0
- OpenClaw `2026.5.12` 호환 (`peerDependencies`, `minHostVersion`, `compat.pluginApi`, `build.openclawVersion` 명시)
- `openclaw.plugin.json`에 `channelConfigs.kakao.schema` 추가 → OpenClaw UI에서 설정 자동 생성
- 그룹 정책(`groupPolicy`) 및 그룹 발신자 화이트리스트(`groupAllowFrom`) 추가
- `allowFrom` / `groupAllowFrom`이 `string | number` 모두 허용하도록 타입 확장
- `KakaoDmPolicy`, `KakaoGroupPolicy` 타입 추출 및 `kakaoPlugin`, `setKakaoRuntime` named export 추가
- `tsconfig.json`의 `baseUrl` / `paths` 워크어라운드 제거 (OpenClaw SDK 정식 경로 사용)
- `zod` `^4.4.3` 업데이트, `npm run typecheck` 스크립트 추가
- 채널 핸들러(`src/channel.ts`) 리팩터링 및 동작 정비

### 0.1.0
- 초기 릴리스 (by [@HariFatherKR](https://github.com/HariFatherKR))

## 크레딧

- **원작자**: [HariFatherKR](https://github.com/HariFatherKR) — 초기 플러그인 설계 및 0.1.0 릴리스
- **원본 저장소**: <https://github.com/HariFatherKR/openclaw-kakao-plugin>
- **0.2.0 업데이트**: 최신 OpenClaw(`2026.5.12`) 호환 작업

## 라이선스

MIT
