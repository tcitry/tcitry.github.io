# 仓库约定

## Git 与发布的持续授权（2026-10-27，用户明确授权）

- 用户已授权对其请求范围内、适合公开的站点变更执行完整交付：向 `https://github.com/tcitry/tcitry.github.io.git` 推送任务分支，创建以 `main` 为目标的 PR，在相关检查通过并审阅差异后合并，沿本仓库既有生产链路发布到 `https://yindongliang.com`；不再逐次询问是否可以 push、建 PR、合并或发布。仍不直接推送 `main`。
- 配套内容仓库仅限 `https://github.com/tcitry/Blog.git`；涉及 MDX 新组件时先满足站点依赖，再合并内容，跟进生产构建并核验实际页面。发布的检查、独立产物和配置要求继续适用。
- 授权不扩大到其他仓库或发布目的地、无关改动、既有草稿发布、凭据或私人数据公开，不授权强推、删除历史或绕过检查；用户当前任务中的暂停、仅本地、暂不发布等限制优先。
- `AGENTS.md` 记录用户授权，不能修改或绕过宿主的自动审批策略。此前拒绝的操作可凭本次明确授权与已核对的目标重新提交审批；若仍被拒绝，说明具体操作和理由，不改用间接途径绕过。

## 开发边界

- 与用户使用中文交流，站点统一称为 `tcitry-blog`。
- 站点功能只在本仓库处理；仅在用户明确要求时向独立 Blog 内容仓库写入文档。
- 日常在自己的任务分支工作，完成检查后创建以 `main` 为目标的 PR，并按上述持续授权合并和发布；不得直接推送 `main`。迁移前主分支是 `master`，Hugo 备份位于 `hugo-book` / `master`；除历史核对外不修改旧实现。
- 本站使用 Astro + `@tcitry/astro-book`。业务覆写维护在 `src/`，通用主题维护在独立 astro-book 仓库；主题改动先发布准确 npm 版本，再更新本站依赖和 lockfile。
- `package.json` 是安装、开发、检查、构建和发布命令的唯一事实来源。首次检出运行 `npm run setup`。
- `BLOG_DIR` 是只读内容源。私有内容、生成文件、凭据、本机路径和安装后的商业组件源码不得进入 Git。
- 修改 Convex 代码前先读 `convex/_generated/ai/guidelines.md`。
- 改写 Blog 技术文档时读取 `.agents/skills/blog-technical-docs/SKILL.md`，并以 Blog 内容仓库当前规则为准。

## 云端依赖安装与网络排查

- 云环境配置出口代理时，先检查环境状态中的网络策略与凭据 readiness，以及 `HTTP_PROXY`、`HTTPS_PROXY` 和 CA 配置是否已注入；保留这些设置。Token 已配置时，不因一次安装失败先要求用户重新登录或重新提供凭据。
- npm 能访问 registry 不代表 postinstall 的原生 Node `fetch()` 已使用代理。先用 `node --help` 确认支持环境代理，再为安装或修复命令设置 `NODE_USE_ENV_PROXY=1`，例如 `NODE_USE_ENV_PROXY=1 npm run setup`；以实际请求和安装结果验证。
- HeroUI Pro 的安装器会把不同异常统一显示为 `Access denied`。若底层错误是 `fetch failed`，先检查代理、DNS、连接与证书错误，并区分代理响应和服务端响应；不能仅凭这一通用提示断定 Token 无效或缺少许可证。
- 2026-10-20 已验证的修复命令是 `NODE_USE_ENV_PROXY=1 npm rebuild @heroui-pro/react`：使用已注入的 `HEROUI_AUTH_TOKEN` 完成下载后，CSS 导出恢复，完整 `build` 与 `verify` 通过。后续同类问题先复用这一排查路径，不把此次成功当作未来认证永远有效的保证。
- 排查只输出必要的域名、HTTP 状态和脱敏后的底层错误代码。不得打印 Token、请求体、认证头、完整环境或带下载凭据的 URL；HeroUI Pro 的旧回退路径可能直接包含 Token。
- 不取消代理、不绕过网络策略、不关闭 TLS 校验。安装后检查实际包导出与所需 CSS 能否解析，再执行与任务相关的构建验证；不能只凭安装命令退出成功就宣称站点已修复。

## 产品与内容约束

- 保持历史 URL、canonical pathname、标题锚点、taxonomy、feed 和静态内容边界；空栏目入口由 `scripts/site-pages.mjs` 维护。
- 全站正文宽度以文章页为基准。Weekly 列表是宽布局例外：每页 40 期，桌面 4 列，并保留无 JavaScript 可访问的分页链接。
- 主题默认代码块已被本站 HeroUI Pro CodeBlock 替换，不得退回主题默认展示。
- 登录、AI 对话、个人内容、咨询、会员和账户操作统一进入右侧助手面板；评论与当前文章收藏保留在文章页。`/chat/`、`/me/` 和旧 Worker `/api/chat` 不属于兼容 URL。
- 停用 GitHub 登录与注册，保留 Google、Google One Tap 及原有邮箱、密码、用户名登录配置；不得把“仅移除 GitHub”扩大为关闭其他认证方式，不删除既有用户或历史 GitHub Discussions。登录按钮必须先打开官方 Clerk modal，选择 Google 后在当前标签页走 OAuth redirect，并回到当前页；不整体搬走登录表单或用托管页跳转替代初始入口。Clerk Account Portal 可承接必要的后续注册、验证与会话步骤，本站不维护 /sso-callback/ 页面。Google One Tap 使用官方组件，不覆盖认证或 callback 方法、不自行创建账号或执行 transfer。连接配置、代码部署与真实登录验收分别说明状态。
- 助手只使用 Clerk + Convex Agent。AI Search 匿名搜索与登录后 AI 对话共用既有 `tcitry-blog-search` 及关联 Gateway `tcitry-blog-chat`；不得重新引入 Worker 聊天或检索桥。
- 评论使用 Convex，以 canonical pathname 关联文章。未登录只返回聚合数量；正文、回复、附件和个人状态必须在后端鉴权。历史 GitHub Discussions 在另行迁移前保持不变。
- 私人收藏、评论、咨询、附件和 AI 会话不得进入公开 AI Search 语料。
- 账户、评论、会员、AI 对话和权限细节见 `docs/member-services.md`；AI Search、Gateway、索引和同步见 `docs/ai-search.md`；演示与 MDX 约定见 `docs/demo-authoring.md`。

## 配置与发布

- Clerk development/production 和 Convex development/production 必须隔离；AI Search 与 Gateway 共用现有资源。前端和对应 Convex 使用同一个 AI Search public endpoint hostname。
- 真实配置只放 Git 忽略的本地 env 或平台设置；Git 只保留无真实值的 `.env.example`。提交前运行 `npm run check:public` 并人工检查 diff。
- 普通 `build` 生成 noindex 本地预览，不得发布到生产域名。生产发布流程、变量位置和内容更新触发以 `docs/continuous-deployment.md` 为准。
- 合并站点 PR 到 `main` 会触发生产发布。按变更范围完成登录与权限链路、检查、测试、生产构建、产物验证和脱敏后，通过 PR 提交；配置或验收缺失时在任务分支明确记录，不直接推送 `main`。
- 生产发布使用独立检出、独立依赖和独立 `dist/`，固定已审查的内容提交。不得上传可能被并行任务改写的共享产物。
- `DEV-3183` 正式切换前，普通 `main` 发布默认维持 `BLOG_WORKER_TOPOLOGY=split`（`wrangler.jsonc` 仍指向 `tcitry-blog` / `worker/index.ts`）；合并单 Worker 配置通过 `BLOG_WORKER_TOPOLOGY=unified` 显式启用，详见 `docs/cloudflare-publication.md`。
- 修改主题或渲染后运行项目定义的 check、test、build 和 verify；生产变更使用对应 production 验证。公开主题 CI 成功不代表博客已部署。

<!-- convex-ai-start -->

This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read
`convex/_generated/ai/guidelines.md` first** for important guidelines on
how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running
`npx convex ai-files install`.

<!-- convex-ai-end -->
