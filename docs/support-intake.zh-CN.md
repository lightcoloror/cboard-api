# 网站隐私咨询与删除申请受理

2026-11-04｜Codex｜本地候选，尚未部署。

复用：CBoard API 的 Express/Mongoose、validator、rate-limiter-flexible、固定路由日志、Bearer/User/DeviceSession 和既有账号删除协调器。未新增依赖、邮件服务、客服平台或公网管理端。

## 启用与边界

`app.js` 挂载 `/support`，默认 `SUPPORT_REQUESTS_ENABLED` 不为 `true` 时返回503。前端拟定 `https://tuyujia.com.cn/support/`，请求同域 `/api/support/...`，沿用既有 `/api` 前缀去除约定。正式启用和网关放行需另行部署批准。本轮没有修改服务器配置、开启生产接口或发布网站。

静态页面需配置 `X-Frame-Options: DENY` 和 CSP `frame-ancestors 'none'` 响应头；HTML内的CSP限制外部脚本、连接、表单，但不能独自替代防嵌入响应头。对应候选片段随网站交付。

接口：

| 方法及路径 | 行为 |
|---|---|
| POST /support/requests | 建立或核对同一申请；读取落库结果才回执 |
| POST /support/requests/status | 用申请ID＋查询码查看种类、时间、状态、人工反馈，不回显邮箱或正文 |
| POST /support/requests/verify | 复用完整Bearer头的既有鉴权和有效设备会话，仅绑定与申请邮箱相符的本人账号 |

申请ID是UUIDv4，查询码32字节安全随机；服务端只保存SHA256哈希并用timingSafeEqual比较。`clientCreatedAt`是稳定申请输入的一部分，用于在原记录过期清理后拒绝旧输入重新建立，不作为身份凭证；新建允许设备时间最多领先5分钟、输入建立24小时内，已存在申请在180天窗口内按原身份重试。设备时间不正确或离线草稿长期未送达时需用户核对并明确重新申请，不能静默更新时间/编号。

JSON上限12KiB，正文2000字符，邮箱254字符；拒绝额外字段、附件及不合法类型。所有接口默认同一IP每小时30次，提交、查询和核验共用预算，429有Retry-After。部署多实例使用同一Mongo限流集合，存储异常503失败关闭。Origin白名单为官网和Web应用，`null`及外站拒绝；无Origin非浏览器可请求，Origin不当作认证，无Cookie授权或匿名管理功能。

## 受理人员操作

仅获授权的服务器运维人员在受控终端使用现有数据库凭据。`SUPPORT_OPERATOR_MONGO_URI`来自私密配置；不要写进命令、工单、仓库或模型请求。CLI不加载db.js、不运行seeds，也不自动读取生产env。

输入文件内容示例（仅结构，ID需使用当前真实待处理申请，不复制这里的合成值到生产操作）：

```json
{"status":"received"}
```

```text
node scripts/supportRequests.js list /private/list-input.json
node scripts/supportRequests.js show /private/single-input.json
node scripts/supportRequests.js reply /private/reply-input.json
```

`list`默认只列50条ID、种类、状态、修订和到期日，按到期日优先；不得批量导出正文。`show`需明确单个id，输出该单处理必需的信息，不能粘到公共日志。日常负责人需定期检查待处理和临近到期项目；上线前由负责人明确值守安排，本轮没有代替用户指定人员或启动告警。

回复输入：`id`、稳定的UUIDv4 `operationId`、读到的 `expectedRevision`、`status`、`reply`、`operator`、`note`。每个明确回复动作生成一次operationId；丢回执用同一文件重试，不改修订或另造operationId凑成功。复读识别已保存的同一动作，不覆盖后续答复；不同内容同ID或修订变化要求重新查看。

状态：received、needs_verification、identity_verified、in_review、replied、closed。identity_verified只由真实Bearer核验建立，CLI不能填写；删除类未核验不得进入in_review。replied可继续核验/处理，closed拒绝旧动作重新打开；关闭后需要继续时由用户明确新申请，不覆盖旧记录。

## 账号和特定数据删除

1. 查询码只证明有该申请查看权；邮箱或查询码都不能证明账号归属。本人通过现有登录接口核验后，记录内部用户ID和时间，密码/会话令牌不进入申请库。
2. 核验本人账号仍不等于可删除家庭其他成员内容。处理人核对数据范围、共享影响和权限，必要时先反馈补充说明；不得要求在公开申请正文上传身份证、病历或密码。
3. 账号删除复用 `careClosure.js` 预览、`careClosureReceipt.js` 的回执准备及 `careClosureConfirm.js` 的明确确认；已确认任务复用既有worker/`run-care-closure.sh`。开关、权限、阻塞与回执缺失就停止并如实反馈，**不为受理单启用原本关闭的注销功能，不直接Mongo删User，不调用cleanupAccountData绕过协调器**。
4. 特定个人数据删除按已有图库、收藏、接收记录等对应授权接口处理，不用整账号删除代替部分删除。现有路径不支持或影响他人时，说明范围和限制；新增删除工具、真实数据处理需另行明确授权。
5. 只有查到实际处理回执及必要范围核对后，人工反馈才能写实际完成的内容。`replied`/`closed`只是受理状态，不能被解释为“已删除”。本阶段没有运行真实或合成账号删除协调器；实际测试证明入口不会隐式删除。
6. 遗留删除任务用既有 `inspectCareClosureJob.js` 和 [注销诊断说明](closure-diagnostics.zh-CN.md)读取状态；不要因超时清claim、重发第二次删除或伪造完成。

## 保存、留存、失败和恢复

一条Mongo记录原子$setOnInsert，以唯一_id隔离重复；保存后核对查询码哈希、输入摘要和原文字。未知结果保持原ID/码/创建时间；内容冲突409不覆盖原记录。人工反馈按修订CAS和operationId识别重试。状态查询对不存在、错误码及过期统一404。

在线受理记录从提交起180天过期，TTL索引由受理服务显式核对创建；查询不依赖TTL删除时刻，过期后不开放。处理队列展示到期日，负责人应在到期前处理和反馈，不让工单等到清理才发现。Mongo TTL不是实时秒级删除承诺；服务器备份的既有隔离/轮换、恢复时的过期检查仍需部署核对，不能把“TTL已建”写成所有备份已删除。

网页对输入未通过校验的400允许修改；网络未知、503等保留相同申请重试。发送前凭据写入并读回失败则不发送；服务器已收到而本地清理失败，页面显示两者区别并保留同身份重试。没有自动重试、外部SDK、AI、短信或附件上传。核验登录关闭/崩溃后可能仍有会话，页面明确提示从既有设备会话管理核对，绝不凭网页关闭宣称退出完成。

## 验收与回滚

新增定向测试 `test/controllers/supportRequests.unit.js`，实际Mongo及HTTP夹具 `test/integration/supportRequestsHttp.mongo.integration.js`。实际结果见交付目录；不可用内存替身代替Mongo落盘。既有账号和删除模块代码未修改。

回滚关闭本轮开关、撤回新增静态页面及受理挂载即可；保留已存在SupportRequest记录和索引，不删除数据库、图库或已有工单。回复CLI变更不得抹去审计。无本轮服务部署，不声称已有线上回滚版本。

意图：补网站权利受理闭环。决策：复用底座、无邮件依赖、先核验再走原删除流程。理由：降低成本并阻止误删与假成功。证据：本阶段注入故障、实际Mongo与浏览器回执。范围：本地代码、合成测试及候选文档，未部署或生效。
