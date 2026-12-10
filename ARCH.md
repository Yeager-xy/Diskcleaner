# DiskCleaner 架构与接口契约

单文件 Windows 桌面工具。`csc.exe`（.NET Framework 4.8）编译 C# 核心，内嵌 Web UI 由进程内 HTTP 服务提供。

## 分层

```
src/             C# 核心（.NET Framework 4.8，C# 5 语法）
  Program.cs     入口：解析参数、启动服务、开窗口
  HttpServer.cs  TcpListener 上的最小 HTTP/1.1
  Api.cs         路由与 JSON 编解码
  State.cs       全局扫描状态
  Scan/          扫描、树、聚合、硬链接去重
  Rules/         规则加载与匹配
  Clean/         闸门、计划、执行、回执
ui/              静态前端（无构建步骤，原生 ES 模块）
rules/rules.json 分级规则库
bin/DiskCleaner.exe
```

**核心与界面零耦合**：核心不引用任何 UI 类型，前端只依赖下述 HTTP 契约。

## 语言约束

`csc.exe` 只支持 C# 5。禁止使用：`$""` 字符串插值、`?.`、`nameof`、`out var`、元组、模式匹配、`=>` 表达式体成员。可用：`async/await`、LINQ、`var`、泛型、lambda。

## HTTP 契约

基址 `http://127.0.0.1:<port>/`。所有响应 `Content-Type: application/json; charset=utf-8`。
失败统一返回 `{"error":{"code":"...","message":"..."}}`，HTTP 状态 4xx/5xx。

### GET /api/volumes

```json
[{ "letter":"C", "label":"Windows-SSD", "fs":"NTFS", "total":240276492288,
   "free":43031822336, "used":197244669952, "usedPct":82.1, "isNtfs":true }]
```

### POST /api/scan

请求 `{ "root":"C:\\", "preferMft":true }`
响应 `{ "scanId":"s1" }`

### GET /api/scan/status?scanId=s1

```json
{ "state":"idle|scanning|done|cancelled|error",
  "scanId":"s1", "root":"C:\\", "phase":"mft|walk",
  "nodes":523410, "files":498322, "dirs":25088,
  "unreadable":12, "hardlinksDeduped":169563, "dedupedBytes":19000000000,
  "bytes":197244669952, "allocBytes":198000000000,
  "elapsedMs":12400, "currentPath":"C:\\Windows\\...",
  "error":null }
```

`nodes/files/dirs/bytes` 在扫描过程中持续增长，前端应轮询刷新进度而非等待完成。

### POST /api/scan/cancel

请求 `{ "scanId":"s1" }` → `{ "ok":true }`

### GET /api/children

查询参数：`id`（节点 id，根为 `0`）、`offset`（默认 0）、`limit`（默认 200，上限 2000）、
`sort`（`size|alloc|name|mtime|files`，默认 `size`）、`order`（`asc|desc`，默认 `desc`）、`filter`（名称子串，可选）。

```json
{ "id":0, "total":42, "offset":0, "limit":200,
  "items":[{ "id":17, "name":"Windows", "isDir":true, "size":41000000000,
             "alloc":41500000000, "files":312000, "dirs":25088,
             "mtime":1765000000000, "pct":20.7, "tier":"forbidden",
             "hasChildren":true }] }
```

`mtime` 为 Unix 毫秒，0 表示不可用。`pct` 是占父节点 `size` 的百分比。`tier` 见下。

### GET /api/treemap

查询参数：`anchor`（默认 0）、`depth`（默认 2，上限 4）、`topPerLevel`（默认 24，上限 200）。
只返回**当前锚点下 depth 层**的矩形数据，绝不返回整树。

```json
{ "anchor":0, "anchorName":"C:\\", "total":197244669952,
  "items":[{ "id":17, "name":"Windows", "value":41000000000,
             "tier":"forbidden", "isDir":true, "depth":1, "ext":"dir" },
           { "id":99, "name":"其他 (128 项)", "value":1234567,
             "tier":"other", "isDir":false, "depth":1, "ext":"other" }] }
```

被 `topPerLevel` 截断的尾部必须聚合成一条 `tier:"other"` 的项，其 `id` 为 -1（不可下钻）。

### GET /api/node?id=17

```json
{ "id":17, "path":"C:\\Windows", "name":"Windows", "isDir":true,
  "size":41000000000, "alloc":41500000000, "files":312000, "dirs":25088,
  "mtime":1765000000000, "tier":"forbidden", "ruleId":"sys.windows",
  "reason":"系统目录，删除会导致系统无法启动",
  "regen":"不会重建", "requiresAdmin":true, "deletable":false }
```

### GET /api/rules

```json
[{ "id":"temp.user", "tier":"safe", "label":"用户临时文件",
   "warn":"正在被占用的文件会跳过", "regen":"使用中自动重建",
   "requiresAdmin":false, "estimate":"0.5-20 GB" }]
```

### GET /api/suggestions

按规则扫描出的可清理候选，按 tier 与可释放字节排序。

```json
{ "totalBytes":8420000000,
  "groups":[{ "tier":"safe", "label":"建议删除",
              "bytes":7200000000,
              "items":[{ "ruleId":"temp.user", "label":"用户临时文件",
                         "path":"C:\\Users\\<用户名>\\AppData\\Local\\Temp",
                         "nodeId":1234, "bytes":1800000000, "files":9821,
                         "regen":"使用中自动重建", "warn":"占用中的文件会跳过" }] }] }
```

### POST /api/plan

请求 `{ "nodeIds":[1234,5678] }`
响应 `{ "planId":"p1", "totalBytes":9000000000, "permanentBytes":1200000000,
        "blocked":[{ "nodeId":99, "reason":"PROTECTED", "message":"系统目录" }],
        "items":[{ "nodeId":1234, "path":"...", "bytes":1800000000,
                   "mode":"recycle|permanent", "tier":"safe" }] }`

`blocked` 中的节点**不会**出现在 `items` 里，前端必须显示被拒原因。

### POST /api/execute

请求 `{ "planId":"p1", "confirmToken":"<planId>" }` → `{ "jobId":"j1" }`

### GET /api/execute/status?jobId=j1

```json
{ "state":"running|done|error", "done":12, "total":20,
  "freedBytes":8200000000, "current":"C:\\...\\x.tmp",
  "reportId":"r1" }
```

### GET /api/report?reportId=r1

```json
{ "reportId":"r1", "freedBytes":8200000000, "elapsedMs":3400,
  "deleted":[{ "path":"...", "bytes":123, "mode":"recycle" }],
  "skipped":[{ "path":"...", "reason":"IN_USE", "message":"被 xxx.exe 占用" }],
  "failed":[{ "path":"...", "code":5, "message":"拒绝访问" }] }
```

### GET /api/export?format=json|csv

导出最近一次报告，`Content-Disposition: attachment`。

## 分级

| tier | 含义 | UI |
|---|---|---|
| `safe` | 建议删除，默认勾选 | 绿 |
| `optional` | 可选删除，默认不勾选 | 黄 |
| `forbidden` | 禁止删除，勾选框禁用 | 灰 |
| `unknown` | 未被规则命中，可手动勾选 | 中性 |

## 闸门原因码

`WILDCARD` `NOT_ABSOLUTE` `PROTECTED` `DENYLIST_DIR` `DENYLIST_EXT`
`OUT_OF_SCOPE` `IS_DIRECTORY` `NOT_FOUND` `REPARSE_IN_PATH`
`IDENTITY_CHANGED` `TOO_LARGE` `ROOT` `METAFILE` `SYSTEM_FILE`

## 前端约束

- 原生 ES 模块，无打包步骤，无外部依赖，不发任何外部网络请求。
- 树图用 Canvas 2D 手写 squarified，可见格子上限 5000，超出聚合成「其他」。
- 清单用固定行高虚拟滚动，DOM 节点数不随行数增长。
- 中文界面。
