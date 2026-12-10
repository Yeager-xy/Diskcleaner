using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;
using DiskCleaner.Clean;
using DiskCleaner.Rules;
using DiskCleaner.Scan;

namespace DiskCleaner
{
    /// <summary>进程级状态。HTTP 线程与扫描线程共享，加锁保护容器本身。</summary>
    public sealed class AppState
    {
        public readonly object Gate = new object();
        public ScanJob Scan;
        public RuleSet Rules = new RuleSet();
        public string UiDir;
        public string RulesPath;

        /// <summary>当前 HTTP 服务与端口。提权重启时要用它让新实例接管同一端口。</summary>
        public HttpServer Server;
        public int Port;

        public readonly Dictionary<string, DeletePlan> Plans = new Dictionary<string, DeletePlan>();
        public readonly Dictionary<string, ExecuteJob> Jobs = new Dictionary<string, ExecuteJob>();
        public readonly Dictionary<string, DeleteReport> Reports = new Dictionary<string, DeleteReport>();
        public DeleteReport LastReport;

        public readonly Dictionary<string, MoveJob> MoveJobs = new Dictionary<string, MoveJob>();
        public readonly Dictionary<string, MoveResult> MoveReports = new Dictionary<string, MoveResult>();
        public MoveResult LastMove;

        private int _moveSeq;
        public string NextMoveJobId() { lock (Gate) { return "mj" + (++_moveSeq); } }

        private int _planSeq;
        private int _jobSeq;

        public string NextPlanId() { lock (Gate) { return "p" + (++_planSeq); } }
        public string NextJobId() { lock (Gate) { return "j" + (++_jobSeq); } }
    }

    public sealed class Api
    {
        private readonly AppState _st;

        public Api(AppState st) { _st = st; }

        public HttpResponse Handle(HttpRequest req)
        {
            string p = req.Path;
            if (p == "/" || p == "/index.html") return ServeStatic("index.html");
            if (p.StartsWith("/api/")) return HandleApi(req, p.Substring(5));
            return ServeStatic(p.TrimStart('/'));
        }

        // ------------------------------------------------------------------ API

        private HttpResponse HandleApi(HttpRequest req, string route)
        {
            try
            {
                switch (route)
                {
                    case "volumes": return GetVolumes();
                    case "scan": return StartScan(req);
                    case "scan/status": return ScanStatus(req);
                    case "scan/cancel": return CancelScan(req);
                    case "children": return Children(req);
                    case "treemap": return Treemap(req);
                    case "node": return Node(req);
                    case "rules": return GetRules();
                    case "suggestions": return Suggestions(req);
                    case "checkup": return Checkup(req);
                    case "advice": return Advice(req);
                    case "move/candidates": return MoveCandidates(req);
                    case "move/check": return MoveCheck(req);
                    case "move/execute": return MoveExecute(req);
                    case "move/status": return MoveStatus(req);
                    case "move/report": return MoveReport(req);
                    case "open": return OpenPath(req);
                    case "elevation": return Elevation(req);
                    case "elevate": return Elevate(req);
                    case "plan": return MakePlan(req);
                    case "execute": return Execute(req);
                    case "execute/status": return ExecuteStatus(req);
                    case "report": return GetReport(req);
                    case "export": return Export(req);
                    case "ping": return HttpResponse.Json("{\"ok\":true}");
                    default: return HttpResponse.Err("NO_ROUTE", "未知接口 " + route, 404);
                }
            }
            catch (FormatException ex)
            {
                return HttpResponse.Err("BAD_JSON", ex.Message, 400);
            }
            catch (Exception ex)
            {
                return HttpResponse.Err("INTERNAL", ex.GetType().Name + ": " + ex.Message, 500);
            }
        }

        private HttpResponse GetVolumes()
        {
            var w = new JsonWriter();
            w.Arr();
            DriveInfo[] drives = DriveInfo.GetDrives();
            for (int i = 0; i < drives.Length; i++)
            {
                DriveInfo d = drives[i];
                try
                {
                    if (d.DriveType != DriveType.Fixed) continue;
                    if (!d.IsReady) continue;

                    long total = d.TotalSize;
                    long free = d.AvailableFreeSpace;
                    long used = total - free;

                    w.Obj();
                    w.Prop("letter").Val(d.Name.Substring(0, 1));
                    w.Prop("label").Val(string.IsNullOrEmpty(d.VolumeLabel) ? d.Name.TrimEnd('\\') : d.VolumeLabel);
                    w.Prop("fs").Val(d.DriveFormat);
                    w.Prop("total").Val(total);
                    w.Prop("free").Val(free);
                    w.Prop("used").Val(used);
                    w.Prop("usedPct").ValD(total > 0 ? used * 100.0 / total : 0);
                    w.Prop("isNtfs").Val(string.Equals(d.DriveFormat, "NTFS", StringComparison.OrdinalIgnoreCase));
                    w.EndObj();
                }
                catch { }
            }
            w.EndArr();
            return HttpResponse.Json(w.ToString());
        }

        private HttpResponse StartScan(HttpRequest req)
        {
            var body = string.IsNullOrEmpty(req.Body) ? new Dictionary<string, object>() : Json.ParseObject(req.Body);
            string rootArg = Json.Str(body, "root", "C:\\");
            string root = NormalizeRoot(rootArg);
            if (root == null) return HttpResponse.Err("BAD_ROOT", "路径不是本地绝对路径: " + rootArg, 400);
            if (!Directory.Exists(root)) return HttpResponse.Err("BAD_ROOT", "目录不存在: " + root, 400);

            lock (_st.Gate)
            {
                if (_st.Scan != null && _st.Scan.State == "scanning")
                    return HttpResponse.Err("BUSY", "已有扫描在进行中", 409);
            }

            var job = new ScanJob(root);
            job.ScanId = "s" + DateTime.UtcNow.Ticks.ToString();
            job.Tree = new Tree(root);
            job.State = "scanning";
            job.Phase = "walk";

            lock (_st.Gate) { _st.Scan = job; }

            bool preferMft = Json.Bool(body, "preferMft", false);
            bool elevated = Safety.IsElevated();
            string driveLetter = root.Substring(0, 1);
            bool isNtfs = false;
            try
            {
                var di = new DriveInfo(driveLetter);
                isNtfs = di.IsReady && string.Equals(di.DriveFormat, "NTFS", StringComparison.OrdinalIgnoreCase);
            }
            catch { }

            var t = new Thread(delegate()
            {
                try
                {
                    // 管理员 + NTFS 时走 MFT 直读，比目录遍历快一个数量级；
                    // 任何一步不满足就回退遍历，两条路径产出的树结构完全一致。
                    bool usedMft = false;
                    if (preferMft && elevated && isNtfs)
                    {
                        string mftReason;
                        usedMft = Mft.TryScan(job, out mftReason);
                        if (!usedMft && mftReason != null) job.Note = "未使用 MFT：" + mftReason;
                    }
                    if (!usedMft)
                    {
                        job.Phase = "walk";
                        Walker.Scan(job);
                    }
                    if (job.State == "cancelled") return;

                    job.Phase = usedMft ? "mft" : "walk";
                    job.Tree.Aggregate();

                    // MFT 结果必须过这一关：文件占用的总和应当略小于卷已用量
                    // （差额是 $MFT、$LogFile 等 NTFS 元数据）。偏差过大说明解析有问题，
                    // 宁可慢一次也不能把错的数字报给用户。
                    if (usedMft)
                    {
                        long alloc = job.Tree.Alloc[0];
                        long used = VolumeUsed(driveLetter);
                        bool sane = used <= 0 || (alloc <= (long)(used * 1.02) && alloc >= (long)(used * 0.90));
                        if (!sane)
                        {
                            // 说明写进 Note，不能用 LastError —— 后面的遍历会往里塞目录错误，把原因覆盖掉
                            job.Note = "MFT 结果偏差过大：文件合计 " + (alloc / 1024 / 1024) + " MB，卷已用 "
                                + (used / 1024 / 1024) + " MB（应为已用量的 90%-102%），已自动改用遍历模式";
                            job.Tree = new Tree(root);
                            job.ResetCounters();
                            job.Phase = "walk";
                            Walker.Scan(job);
                            if (job.State == "cancelled") return;
                            job.Tree.Aggregate();
                            usedMft = false;
                            job.Phase = "walk";
                        }
                    }

                    // 规则套在完整的树上，UI 才能在浏览时就看到分级
                    RuleSet rules = RuleSet.Load(_st.RulesPath);
                    rules.Apply(job.Tree);
                    lock (_st.Gate) { _st.Rules = rules; }

                    job.MarkDone();
                }
                catch (Exception ex)
                {
                    job.MarkError(ex.GetType().Name + ": " + ex.Message);
                }
            });
            t.IsBackground = true;
            t.Name = "scanner";
            t.Start();

            var w = new JsonWriter();
            w.Obj(); w.Prop("scanId").Val(job.ScanId); w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private static long VolumeUsed(string letter)
        {
            try
            {
                var di = new DriveInfo(letter);
                if (di.IsReady) return di.TotalSize - di.AvailableFreeSpace;
            }
            catch { }
            return 0;
        }

        private static string NormalizeRoot(string p)
        {
            if (string.IsNullOrWhiteSpace(p)) return null;
            p = p.Trim().Trim('"');
            if (p.Length == 1 && char.IsLetter(p[0])) p = p + ":\\";
            if (p.Length == 2 && char.IsLetter(p[0]) && p[1] == ':') p = p + "\\";
            if (p.Length < 3 || !char.IsLetter(p[0]) || p[1] != ':') return null;
            if (!Directory.Exists(p)) return null;
            // 根名必须以反斜杠结尾，否则 Tree.Path 拼出的子路径会少一个分隔符
            if (!p.EndsWith("\\")) p = p + "\\";
            return p;
        }

        private HttpResponse ScanStatus(HttpRequest req)
        {
            ScanJob job;
            lock (_st.Gate) { job = _st.Scan; }
            if (job == null)
            {
                var w0 = new JsonWriter();
                w0.Obj(); w0.Prop("state").Val("idle"); w0.EndObj();
                return HttpResponse.Json(w0.ToString());
            }

            long elapsed = job.ElapsedMs;
            if (job.State == "scanning") elapsed = Environment.TickCount - job.StartedAtMs;

            long nodes, files, dirs;
            long bytes = 0, alloc = 0;
            Tree t = job.Tree;
            if (t != null)
            {
                if (job.State == "scanning") { nodes = t.Count; files = t.Count; dirs = 0; }
                else
                {
                    nodes = t.Count; files = t.TotalFiles; dirs = t.TotalDirs;
                    bytes = t.Size[0]; alloc = t.Alloc[0];
                }
            }
            else { nodes = files = dirs = 0; }

            var w = new JsonWriter();
            w.Obj();
            w.Prop("state").Val(job.State);
            w.Prop("scanId").Val(job.ScanId);
            w.Prop("root").Val(job.Root);
            w.Prop("phase").Val(job.Phase);
            w.Prop("nodes").Val(nodes);
            w.Prop("files").Val(files);
            w.Prop("dirs").Val(dirs);
            w.Prop("unreadable").Val(job.Unreadable);
            w.Prop("hardlinksDeduped").Val(job.DedupedLinks);
            w.Prop("dedupedBytes").Val(job.DedupedBytes);
            w.Prop("reparseSkipped").Val(job.ReparseSkipped);
            w.Prop("bytes").Val(bytes);
            w.Prop("allocBytes").Val(alloc);
            w.Prop("elapsedMs").Val(elapsed);
            w.Prop("currentPath").Val(job.CurrentPath);
            w.Prop("note").Val(job.Note);
            w.Prop("lastError").Val(job.LastError);
            w.Prop("error").Val(job.Error);
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private HttpResponse CancelScan(HttpRequest req)
        {
            lock (_st.Gate)
            {
                if (_st.Scan != null) _st.Scan.CancelRequested = true;
            }
            var w = new JsonWriter(); w.Obj(); w.Prop("ok").Val(true); w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private Tree ReadyTree()
        {
            lock (_st.Gate)
            {
                if (_st.Scan == null || _st.Scan.Tree == null) return null;
                if (_st.Scan.State != "done") return null;
                return _st.Scan.Tree;
            }
        }

        private HttpResponse Children(HttpRequest req)
        {
            Tree t = ReadyTree();
            if (t == null) return HttpResponse.Err("NO_SCAN", "尚未完成扫描", 409);

            int id = req.QInt("id", 0);
            if (id < 0 || id >= t.Count) return HttpResponse.Err("BAD_NODE", "节点不存在", 400);

            int offset = Math.Max(0, req.QInt("offset", 0));
            int limit = Math.Max(1, Math.Min(2000, req.QInt("limit", 200)));
            string sort = req.Q("sort", "size");
            bool desc = req.Q("order", "desc") != "asc";
            string filter = req.Q("filter", null);

            int[] kids = t.ChildrenSorted(id, sort, desc);
            long selfSize = t.Size[id];

            var w = new JsonWriter();
            w.Obj();
            w.Prop("id").Val(id);
            w.Prop("total").Val(kids.Length);
            w.Prop("offset").Val(offset);
            w.Prop("limit").Val(limit);
            w.Prop("items").Arr();

            int emitted = 0;
            for (int i = 0; i < kids.Length; i++)
            {
                int k = kids[i];
                if (filter != null && filter.Length > 0)
                {
                    if (t.Name(k).IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0) continue;
                }
                emitted++;
                if (emitted <= offset) continue;
                if (emitted > offset + limit) continue;

                string tier = TierOf(k);
                w.Obj();
                w.Prop("id").Val(k);
                w.Prop("name").Val(t.Name(k));
                w.Prop("isDir").Val(t.IsDir(k));
                w.Prop("size").Val(t.Size[k]);
                w.Prop("alloc").Val(t.Alloc[k]);
                w.Prop("files").Val(t.Files[k]);
                w.Prop("dirs").Val(t.Dirs[k]);
                w.Prop("mtime").Val(t.Mtime[k]);
                w.Prop("pct").ValD(selfSize > 0 ? t.Size[k] * 100.0 / selfSize : 0);
                w.Prop("tier").Val(tier);
                w.Prop("hasChildren").Val(t.FirstChild[k] >= 0);
                w.EndObj();
            }
            w.EndArr();
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private string TierOf(int node)
        {
            RuleSet rules;
            lock (_st.Gate) { rules = _st.Rules; }
            if (rules == null || rules.RuleOf == null || node >= rules.RuleOf.Length) return Tier.Unknown;
            int ri = rules.RuleOf[node];
            if (ri < 0) return Tier.Unknown;
            return rules.Rules[ri].TierValue;
        }

        private HttpResponse Treemap(HttpRequest req)
        {
            Tree t = ReadyTree();
            if (t == null) return HttpResponse.Err("NO_SCAN", "尚未完成扫描", 409);

            int anchor = req.QInt("anchor", 0);
            if (anchor < 0 || anchor >= t.Count) return HttpResponse.Err("BAD_NODE", "节点不存在", 400);
            int depth = Math.Max(1, Math.Min(2, req.QInt("depth", 2)));
            int topPerLevel = Math.Max(4, Math.Min(200, req.QInt("topPerLevel", 24)));

            var w = new JsonWriter();
            w.Obj();
            w.Prop("anchor").Val(anchor);
            w.Prop("anchorName").Val(t.Name(anchor));
            w.Prop("total").Val(t.Size[anchor]);
            w.Prop("items").Arr();

            int budget = 1500;
            EmitLevel(t, anchor, 1, depth, topPerLevel, w, ref budget);

            w.EndArr();
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private void EmitLevel(Tree t, int node, int level, int maxDepth, int topPerLevel, JsonWriter w, ref int budget)
        {
            if (level > maxDepth || budget <= 0) return;

            int[] kids = t.ChildrenSorted(node, "size", true);
            if (kids.Length == 0) return;

            long rest = 0;
            int restCount = 0;
            int shown = 0;

            for (int i = 0; i < kids.Length; i++)
            {
                int k = kids[i];
                if (shown < topPerLevel && t.Size[k] > 0 && budget > 0)
                {
                    w.Obj();
                    w.Prop("id").Val(k);
                    w.Prop("parentId").Val(node);
                    w.Prop("name").Val(t.Name(k));
                    w.Prop("value").Val(t.Size[k]);
                    w.Prop("tier").Val(TierOf(k));
                    w.Prop("isDir").Val(t.IsDir(k));
                    w.Prop("depth").Val(level);
                    w.Prop("ext").Val(ExtOf(t, k));
                    w.EndObj();
                    shown++;
                    budget--;
                }
                else
                {
                    rest += t.Size[k];
                    restCount++;
                }
            }

            if (rest > 0 || restCount > 0)
            {
                w.Obj();
                w.Prop("id").Val(-1);
                w.Prop("parentId").Val(node);
                w.Prop("name").Val("其他 (" + restCount + " 项)");
                w.Prop("value").Val(rest);
                w.Prop("tier").Val("other");
                w.Prop("isDir").Val(false);
                w.Prop("depth").Val(level);
                w.Prop("ext").Val("other");
                w.EndObj();
            }

            if (level < maxDepth)
            {
                for (int i = 0; i < kids.Length && i < topPerLevel; i++)
                {
                    if (budget <= 0) break;
                    int k = kids[i];
                    if (t.IsDir(k) && t.FirstChild[k] >= 0)
                        EmitLevel(t, k, level + 1, maxDepth, Math.Min(topPerLevel, 12), w, ref budget);
                }
            }
        }

        private static string ExtOf(Tree t, int node)
        {
            if (t.IsDir(node)) return "dir";
            string name = t.Name(node);
            int dot = name.LastIndexOf('.');
            if (dot <= 0 || dot == name.Length - 1) return "noext";
            string ext = name.Substring(dot + 1).ToLowerInvariant();
            return ext.Length > 8 ? "other" : ext;
        }

        private HttpResponse Node(HttpRequest req)
        {
            Tree t = ReadyTree();
            if (t == null) return HttpResponse.Err("NO_SCAN", "尚未完成扫描", 409);

            int id = req.QInt("id", -1);
            if (id < 0 || id >= t.Count) return HttpResponse.Err("BAD_NODE", "节点不存在", 400);

            string path = t.Path(id);
            bool isDir = t.IsDir(id);

            RuleSet rules;
            lock (_st.Gate) { rules = _st.Rules; }

            Rule rule = null;
            if (rules != null && rules.RuleOf != null && id < rules.RuleOf.Length)
            {
                int ri = rules.RuleOf[id];
                if (ri >= 0) rule = rules.Rules[ri];
            }

            string tier = rule != null ? rule.TierValue : Tier.Unknown;
            string deny = Safety.CheckPath(path, isDir);
            // 与 Cleaner.AddItem 保持同一判据：禁止分级只约束目录，单个文件仍可手动勾选
            bool tierBlocked = tier == Tier.Forbidden && isDir;
            bool deletable = !tierBlocked && deny == null && id != 0;

            var w = new JsonWriter();
            w.Obj();
            w.Prop("id").Val(id);
            w.Prop("path").Val(path);
            w.Prop("name").Val(t.Name(id));
            w.Prop("isDir").Val(isDir);
            w.Prop("size").Val(t.Size[id]);
            w.Prop("alloc").Val(t.Alloc[id]);
            w.Prop("files").Val(t.Files[id]);
            w.Prop("dirs").Val(t.Dirs[id]);
            w.Prop("mtime").Val(t.Mtime[id]);
            w.Prop("tier").Val(tier);
            w.Prop("ruleId").Val(rule != null ? rule.Id : null);
            w.Prop("label").Val(rule != null ? rule.Label : null);
            w.Prop("reason").Val(Explain(rule, tier, deny));
            w.Prop("regen").Val(rule != null ? rule.Regen : "");
            w.Prop("warn").Val(rule != null ? rule.Warn : "");
            w.Prop("requiresAdmin").Val(rule != null && rule.RequiresAdmin);
            w.Prop("deletable").Val(deletable);
            w.Prop("denyReason").Val(deny);
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private static string Explain(Rule rule, string tier, string deny)
        {
            if (deny != null) return Cleaner.Explain(deny);
            if (rule != null && !string.IsNullOrEmpty(rule.Reason)) return rule.Reason;
            if (tier == Tier.Forbidden) return "系统或程序关键数据";
            return "未被规则覆盖，请自行判断";
        }

        private HttpResponse GetRules()
        {
            RuleSet rules;
            lock (_st.Gate) { rules = _st.Rules; }
            var w = new JsonWriter();
            w.Arr();
            for (int i = 0; i < rules.Rules.Count; i++)
            {
                Rule r = rules.Rules[i];
                w.Obj();
                w.Prop("id").Val(r.Id);
                w.Prop("tier").Val(r.TierValue);
                w.Prop("label").Val(r.Label);
                w.Prop("warn").Val(r.Warn);
                w.Prop("regen").Val(r.Regen);
                w.Prop("requiresAdmin").Val(r.RequiresAdmin);
                w.Prop("estimate").Val(r.Estimate);
                w.EndObj();
            }
            w.EndArr();
            return HttpResponse.Json(w.ToString());
        }

        private HttpResponse Suggestions(HttpRequest req)
        {
            Tree t = ReadyTree();
            if (t == null) return HttpResponse.Err("NO_SCAN", "尚未完成扫描", 409);

            RuleSet rules;
            lock (_st.Gate) { rules = _st.Rules; }
            if (rules == null || rules.Hits.Count == 0) return HttpResponse.Json("{\"totalBytes\":0,\"groups\":[]}");

            // 按 tier 分组，组内按可释放字节排序
            var safe = new List<Hit>();
            var optional = new List<Hit>();
            long total = 0;

            for (int i = 0; i < rules.Hits.Count; i++)
            {
                Hit h = rules.Hits[i];
                if (h.Node <= 0 || h.Node >= t.Count) continue;
                long bytes = t.Size[h.Node];
                if (bytes <= 0) continue;

                Rule r = rules.Rules[h.RuleIndex];
                if (r.TierValue != Tier.Safe && r.TierValue != Tier.Optional) continue;
                if (Safety.CheckPath(t.Path(h.Node), t.IsDir(h.Node)) != null) continue;

                if (r.TierValue == Tier.Safe) safe.Add(h); else optional.Add(h);
                total += bytes;
            }

            Comparison<Hit> cmp = delegate(Hit a, Hit b) { return t.Size[b.Node].CompareTo(t.Size[a.Node]); };
            safe.Sort(cmp);
            optional.Sort(cmp);

            var w = new JsonWriter();
            w.Obj();
            w.Prop("totalBytes").Val(total);
            w.Prop("groups").Arr();
            EmitGroup(w, t, rules, safe, Tier.Safe, "建议删除");
            EmitGroup(w, t, rules, optional, Tier.Optional, "可选删除");
            w.EndArr();
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private void EmitGroup(JsonWriter w, Tree t, RuleSet rules, List<Hit> hits, string tier, string label)
        {
            long groupBytes = 0;
            for (int i = 0; i < hits.Count; i++) groupBytes += t.Size[hits[i].Node];

            w.Obj();
            w.Prop("tier").Val(tier);
            w.Prop("label").Val(label);
            w.Prop("bytes").Val(groupBytes);
            w.Prop("items").Arr();
            for (int i = 0; i < hits.Count && i < 300; i++)
            {
                Hit h = hits[i];
                Rule r = rules.Rules[h.RuleIndex];
                w.Obj();
                w.Prop("ruleId").Val(r.Id);
                w.Prop("label").Val(r.Label);
                w.Prop("path").Val(t.Path(h.Node));
                w.Prop("nodeId").Val(h.Node);
                w.Prop("bytes").Val(t.Size[h.Node]);
                w.Prop("files").Val(t.Files[h.Node]);
                w.Prop("regen").Val(r.Regen);
                w.Prop("warn").Val(string.IsNullOrEmpty(r.Warn) ? r.Warn : (r.Warn.Length > 0 ? r.Warn : ""));
                w.Prop("requiresAdmin").Val(r.RequiresAdmin);
                w.EndObj();
            }
            w.EndArr();
            w.EndObj();
        }

        // ---------------------------------------------------------------- 体检报告

        private sealed class CheckItem
        {
            public int Node;
            public string Name;
            public string Label;
            public string Note;
            public long Bytes;
            public bool RequiresAdmin;
            public string Regen;
            public string Path;
        }

        private const long BigFileMin = 800L * 1024 * 1024;
        private const long OldInstallerMin = 200L * 1024 * 1024;
        private const long OldAgeMs = 180L * 24 * 60 * 60 * 1000;

        private static readonly string[] InstallerExts =
            new string[] { ".exe", ".msi", ".msix", ".iso", ".zip", ".7z", ".rar" };

        private static long NowMs()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        /// <summary>
        /// 面向不熟悉磁盘结构的用户：候选由程序自己挑、自己分组、自己给默认值，
        /// 用户只需要看一眼、去掉不想删的、点确认。禁止删除的项根本不出现在列表里。
        /// </summary>
        private HttpResponse Checkup(HttpRequest req)
        {
            Tree t = ReadyTree();
            if (t == null) return HttpResponse.Err("NO_SCAN", "尚未完成扫描", 409);

            RuleSet rules;
            lock (_st.Gate) { rules = _st.Rules; }

            var claimed = new HashSet<int>();
            var rec = new List<CheckItem>();
            var opt = new List<CheckItem>();
            long keepBytes = 0;
            int keepCount = 0;

            if (rules != null && rules.RuleOf != null && rules.Hits != null)
            {
                for (int i = 0; i < rules.Hits.Count; i++)
                {
                    Hit h = rules.Hits[i];
                    if (h.Node <= 0 || h.Node >= t.Count) continue;
                    long bytes = t.Size[h.Node];
                    if (bytes <= 0) continue;

                    Rule r = rules.Rules[h.RuleIndex];
                    if (r.TierValue == Tier.Forbidden) { keepBytes += bytes; keepCount++; continue; }
                    if (r.TierValue != Tier.Safe && r.TierValue != Tier.Optional) continue;

                    string path = t.Path(h.Node);
                    if (Safety.CheckPath(path, t.IsDir(h.Node)) != null) continue;

                    var item = new CheckItem();
                    item.Node = h.Node;
                    item.Name = t.Name(h.Node);
                    item.Label = r.Label;
                    item.Note = string.IsNullOrEmpty(r.Reason) ? "可安全清理" : r.Reason;
                    item.Bytes = bytes;
                    item.RequiresAdmin = r.RequiresAdmin;
                    item.Regen = r.Regen;
                    item.Path = path;

                    if (r.TierValue == Tier.Safe) rec.Add(item);
                    else opt.Add(item);
                    claimed.Add(h.Node);
                }
            }

            AddDiscovered(t, claimed, opt);

            rec.Sort(delegate(CheckItem a, CheckItem b) { return b.Bytes.CompareTo(a.Bytes); });
            opt.Sort(delegate(CheckItem a, CheckItem b) { return b.Bytes.CompareTo(a.Bytes); });

            long recBytes = 0;
            for (int i = 0; i < rec.Count; i++) recBytes += rec[i].Bytes;
            long optBytes = 0;
            for (int i = 0; i < opt.Count; i++) optBytes += opt[i].Bytes;

            var w = new JsonWriter();
            w.Obj();
            w.Prop("root").Val(t.Name(0));
            w.Prop("recommendedBytes").Val(recBytes);
            w.Prop("optionalBytes").Val(optBytes);
            w.Prop("keepBytes").Val(keepBytes);
            w.Prop("keepCount").Val(keepCount);

            // 卷容量与剩余：让报告能直接说「清理后剩余多少」，否则用户不知道这次够不够
            long volTotal = 0, volFree = 0;
            try
            {
                string r0 = t.Name(0);
                if (r0.Length >= 1)
                {
                    var di = new DriveInfo(r0.Substring(0, 1));
                    if (di.IsReady) { volTotal = di.TotalSize; volFree = di.AvailableFreeSpace; }
                }
            }
            catch { }
            w.Prop("volumeTotal").Val(volTotal);
            w.Prop("volumeFree").Val(volFree);

            w.Prop("groups").Arr();
            EmitCheckGroup(w, "recommended", "建议清理", "缓存和临时文件，删掉系统会自己重建。已替你勾好，不想删的取消勾选即可。", rec, 80);
            EmitCheckGroup(w, "optional", "可以清理", "删了不会坏，但可能还有用。默认不勾选，需要你挑。", opt, 40);
            w.EndArr();
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        /// <summary>
        /// 规则管不到、但用户往往正需要看到的东西：特别大的文件、放了很久的安装包。
        /// </summary>
        private void AddDiscovered(Tree t, HashSet<int> claimedRoots, List<CheckItem> opt)
        {
            var cand = new List<int>();
            int n = t.Count;
            long now = NowMs();
            for (int i = 1; i < n; i++)
            {
                if (t.IsDir(i)) continue;
                if (t.Size[i] < OldInstallerMin) continue;
                cand.Add(i);
            }
            if (cand.Count == 0) return;

            cand.Sort(delegate(int a, int b) { return t.Size[b].CompareTo(t.Size[a]); });

            int taken = 0;
            for (int k = 0; k < cand.Count && taken < 12; k++)
            {
                int i = cand[k];
                if (IsUnderClaimed(t, i, claimedRoots)) continue;

                string name = t.Name(i);
                string ext = Path.GetExtension(name).ToLowerInvariant();
                bool isInstaller = false;
                for (int e = 0; e < InstallerExts.Length; e++)
                    if (ext == InstallerExts[e]) { isInstaller = true; break; }

                long age = t.Mtime[i] > 0 ? now - t.Mtime[i] : 0;
                bool old = age > OldAgeMs;

                string label;
                string note;
                if (isInstaller && old && t.Size[i] >= OldInstallerMin)
                {
                    label = "旧安装包";
                    note = "很久以前下载的安装程序，软件一般早装好了";
                }
                else if (t.Size[i] >= BigFileMin)
                {
                    label = "大文件";
                    note = "程序无法判断它是否有用，请确认后再勾选";
                }
                else continue;

                string path = t.Path(i);
                if (Safety.CheckPath(path, false) != null) continue;

                var item = new CheckItem();
                item.Node = i;
                item.Name = name;
                item.Label = label;
                item.Note = note;
                item.Bytes = t.Size[i];
                item.RequiresAdmin = false;
                item.Regen = "不会重建";
                item.Path = path;
                opt.Add(item);
                taken++;
            }
        }

        private static bool IsUnderClaimed(Tree t, int node, HashSet<int> claimedRoots)
        {
            if (claimedRoots.Count == 0) return false;
            int p = node;
            int guard = 0;
            while (p > 0 && guard++ < 512)
            {
                if (claimedRoots.Contains(p)) return true;
                p = t.Parent[p];
            }
            return false;
        }

        private static void EmitCheckGroup(JsonWriter w, string kind, string label,
            string description, List<CheckItem> items, int cap)
        {
            long total = 0;
            for (int i = 0; i < items.Count; i++) total += items[i].Bytes;

            w.Obj();
            w.Prop("kind").Val(kind);
            w.Prop("label").Val(label);
            w.Prop("description").Val(description);
            w.Prop("bytes").Val(total);
            w.Prop("count").Val(items.Count);
            w.Prop("defaultChecked").Val(kind == "recommended");
            w.Prop("items").Arr();
            int emit = items.Count < cap ? items.Count : cap;
            for (int i = 0; i < emit; i++)
            {
                CheckItem it = items[i];
                w.Obj();
                w.Prop("nodeId").Val(it.Node);
                w.Prop("name").Val(it.Name);
                w.Prop("label").Val(it.Label);
                w.Prop("note").Val(it.Note);
                w.Prop("path").Val(it.Path);
                w.Prop("bytes").Val(it.Bytes);
                w.Prop("requiresAdmin").Val(it.RequiresAdmin);
                w.Prop("regen").Val(it.Regen);
                w.EndObj();
            }
            w.EndArr();
            w.EndObj();
        }

        // -------------------------------------------------- 后续管理建议与搬家

        private sealed class MoveAgg
        {
            public readonly List<int> Nodes = new List<int>();
            public long Video, Image, Audio, Archive;
            public long Total { get { return Video + Image + Audio + Archive; } }
        }

        private static readonly string[] AppAreaNames =
        {
            "AppData", "Program Files", "Program Files (x86)", "ProgramData",
            "Windows", "$Recycle.Bin", "System Volume Information"
        };

        private static bool InAppArea(Tree t, int node, int maxDepth)
        {
            int p = t.Parent[node];
            int guard = 0;
            while (p > 0 && guard++ < maxDepth)
            {
                string nm = t.Name(p);
                for (int i = 0; i < AppAreaNames.Length; i++)
                    if (string.Equals(nm, AppAreaNames[i], StringComparison.OrdinalIgnoreCase)) return true;
                p = t.Parent[p];
            }
            return false;
        }

        /// <summary>一次遍历挑出可搬家的个人文件，并按类型汇总。应用目录里的媒体文件不算。</summary>
        private MoveAgg CollectMedia(Tree t)
        {
            var agg = new MoveAgg();
            int n = t.Count;
            for (int i = 1; i < n; i++)
            {
                if (t.IsDir(i)) continue;
                long sz = t.Size[i];
                if (sz <= 0) continue;
                string kind = Mover.KindOf(t.Name(i));
                if (kind == "other") continue;
                if (InAppArea(t, i, 4)) continue;

                agg.Nodes.Add(i);
                if (kind == "video") agg.Video += sz;
                else if (kind == "image") agg.Image += sz;
                else if (kind == "audio") agg.Audio += sz;
                else agg.Archive += sz;
            }
            return agg;
        }

        private List<MoveItem> TopMedia(Tree t, MoveAgg agg, int top)
        {
            var idx = new List<int>(agg.Nodes);
            idx.Sort(delegate(int a, int b) { return t.Size[b].CompareTo(t.Size[a]); });

            var list = new List<MoveItem>(top);
            for (int i = 0; i < idx.Count && list.Count < top; i++)
            {
                int node = idx[i];
                string path = t.Path(node);
                if (Mover.IsApplicationArea(path)) continue;
                var it = new MoveItem();
                it.Node = node;
                it.Path = path;
                it.Name = t.Name(node);
                it.Bytes = t.Size[node];
                it.Kind = Mover.KindOf(path);
                list.Add(it);
            }
            return list;
        }

        private HttpResponse Advice(HttpRequest req)
        {
            Tree t = ReadyTree();
            if (t == null) return HttpResponse.Err("NO_SCAN", "尚未完成扫描", 409);

            MoveAgg agg = CollectMedia(t);
            long media = agg.Total;

            long appsBytes = 0;
            int appsCount = 0;
            int[] kids = t.Children(0);
            for (int i = 0; i < kids.Length; i++)
            {
                string nm = t.Name(kids[i]);
                if (string.Equals(nm, "Program Files", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(nm, "Program Files (x86)", StringComparison.OrdinalIgnoreCase))
                {
                    appsBytes += t.Size[kids[i]];
                    for (int c = t.FirstChild[kids[i]]; c >= 0; c = t.NextSibling[c]) appsCount++;
                }
            }

            long pagefile = 0, hiberfile = 0;
            for (int i = 0; i < kids.Length; i++)
            {
                string nm = t.Name(kids[i]);
                if (string.Equals(nm, "pagefile.sys", StringComparison.OrdinalIgnoreCase)) pagefile = t.Size[kids[i]];
                if (string.Equals(nm, "hiberfil.sys", StringComparison.OrdinalIgnoreCase)) hiberfile = t.Size[kids[i]];
            }

            long volTotal = 0, volFree = 0;
            try
            {
                string r0 = t.Name(0);
                if (r0.Length >= 1)
                {
                    var di = new DriveInfo(r0.Substring(0, 1));
                    if (di.IsReady) { volTotal = di.TotalSize; volFree = di.AvailableFreeSpace; }
                }
            }
            catch { }
            double freePct = volTotal > 0 ? volFree * 100.0 / volTotal : 0;

            var w = new JsonWriter();
            w.Obj();
            w.Prop("volumeTotal").Val(volTotal);
            w.Prop("volumeFree").Val(volFree);
            w.Prop("freePct").ValD(freePct);
            w.Prop("items").Arr();

            // 1 空间紧张程度
            string sev = freePct < 10 ? "critical" : (freePct < 20 ? "warn" : "info");
            EmitAdvice(w, "space", sev,
                "系统盘剩余 " + Math.Round(freePct, 1) + "%",
                freePct < 10
                    ? "剩余空间低于 10%，Windows 更新、临时文件和虚拟内存都会受影响，建议尽快清理或搬家。"
                    : (freePct < 20
                        ? "剩余空间偏少。C 盘长期保持在 20% 以上，系统会比较稳。"
                        : "剩余空间还算宽裕，保持现在的习惯即可。"),
                0, "none");

            // 2 应用体积
            if (appsBytes > 0)
            {
                EmitAdvice(w, "apps", appsBytes > 40L * 1024 * 1024 * 1024 ? "warn" : "info",
                    "已安装程序占了 " + FmtGb(appsBytes) + "，共 " + appsCount + " 个",
                    "装软件时把安装路径改到其他盘，这部分体积就不会长在 C 盘上。已经装好的程序别直接剪切——"
                    + "会导致快捷方式失效、卸载信息丢失，要用卸载重装的方式迁移。",
                    appsBytes, "none");
            }

            // 3 个人媒体文件
            if (media > 0)
            {
                EmitAdvice(w, "media", media > 5L * 1024 * 1024 * 1024 ? "warn" : "info",
                    "照片视频音乐合计 " + FmtGb(media),
                    BuildMediaDetail(agg),
                    media, "move");
            }

            // 4 休眠与页面文件
            if (hiberfile > 0)
            {
                EmitAdvice(w, "hiberfil", "info",
                    "休眠文件占了 " + FmtGb(hiberfile),
                    "如果你从不用「休眠」和「快速启动」，可以在管理员命令行执行 powercfg /h off 直接释放这部分。"
                    + "不要手动删 C:\\hiberfil.sys，删不掉也会破坏系统配置。",
                    hiberfile, "none");
            }
            if (pagefile > 0)
            {
                EmitAdvice(w, "pagefile", "info",
                    "虚拟内存文件占了 " + FmtGb(pagefile),
                    "可以把它挪到其他盘：系统属性 → 高级 → 性能设置 → 高级 → 虚拟内存。"
                    + "不要直接删 C:\\pagefile.sys。",
                    pagefile, "none");
            }

            // 5 长期习惯
            EmitAdvice(w, "habit", "info",
                "三个能长期守住 C 盘的习惯",
                "一、软件默认装到 D 盘；二、视频照片放专门的数据盘；三、开启「存储感知」让系统自动清临时文件。",
                0, "none");

            w.EndArr();
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private static string BuildMediaDetail(MoveAgg agg)
        {
            var parts = new List<string>(4);
            if (agg.Video > 0) parts.Add("视频 " + FmtGb(agg.Video));
            if (agg.Image > 0) parts.Add("照片 " + FmtGb(agg.Image));
            if (agg.Audio > 0) parts.Add("音乐 " + FmtGb(agg.Audio));
            if (agg.Archive > 0) parts.Add("压缩包 " + FmtGb(agg.Archive));
            string head = string.Join("、", parts.ToArray());
            return head + "。这些文件放在哪个盘都能正常打开，程序可以帮你搬到其他盘，"
                + "搬完 C 盘立刻多出这部分空间。";
        }

        private static void EmitAdvice(JsonWriter w, string id, string severity, string title,
            string detail, long savingBytes, string action)
        {
            w.Obj();
            w.Prop("id").Val(id);
            w.Prop("severity").Val(severity);
            w.Prop("title").Val(title);
            w.Prop("detail").Val(detail);
            w.Prop("savingBytes").Val(savingBytes);
            w.Prop("action").Val(action);
            w.EndObj();
        }

        private static string FmtGb(long bytes)
        {
            double gb = bytes / 1024.0 / 1024.0 / 1024.0;
            if (gb >= 1) return Math.Round(gb, 1).ToString("0.#") + " GB";
            return Math.Round(bytes / 1024.0 / 1024.0, 0).ToString("0") + " MB";
        }

        private HttpResponse MoveCandidates(HttpRequest req)
        {
            Tree t = ReadyTree();
            if (t == null) return HttpResponse.Err("NO_SCAN", "尚未完成扫描", 409);

            MoveAgg agg = CollectMedia(t);
            int top = Math.Max(10, Math.Min(500, req.QInt("top", 200)));
            List<MoveItem> items = TopMedia(t, agg, top);

            var w = new JsonWriter();
            w.Obj();
            w.Prop("totalBytes").Val(agg.Total);
            w.Prop("videoBytes").Val(agg.Video);
            w.Prop("imageBytes").Val(agg.Image);
            w.Prop("audioBytes").Val(agg.Audio);
            w.Prop("archiveBytes").Val(agg.Archive);
            w.Prop("itemCount").Val(agg.Nodes.Count);
            w.Prop("items").Arr();
            for (int i = 0; i < items.Count; i++)
            {
                MoveItem it = items[i];
                w.Obj();
                w.Prop("nodeId").Val(it.Node);
                w.Prop("name").Val(it.Name);
                w.Prop("path").Val(it.Path);
                w.Prop("bytes").Val(it.Bytes);
                w.Prop("kind").Val(it.Kind);
                w.EndObj();
            }
            w.EndArr();

            // 其他固定磁盘，作为搬家目的地候选
            w.Prop("drives").Arr();
            DriveInfo[] all = DriveInfo.GetDrives();
            string self = t.Name(0).Substring(0, 1).ToUpperInvariant();
            for (int i = 0; i < all.Length; i++)
            {
                try
                {
                    DriveInfo d = all[i];
                    if (d.DriveType != DriveType.Fixed || !d.IsReady) continue;
                    string letter = d.Name.Substring(0, 1).ToUpperInvariant();
                    if (letter == self) continue;
                    w.Obj();
                    w.Prop("letter").Val(letter);
                    w.Prop("label").Val(string.IsNullOrEmpty(d.VolumeLabel) ? letter + ":" : d.VolumeLabel);
                    w.Prop("fs").Val(d.DriveFormat);
                    w.Prop("total").Val(d.TotalSize);
                    w.Prop("free").Val(d.AvailableFreeSpace);
                    w.EndObj();
                }
                catch { }
            }
            w.EndArr();
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private HttpResponse MoveCheck(HttpRequest req)
        {
            string letter = req.Q("target", null);
            if (string.IsNullOrEmpty(letter)) return HttpResponse.Err("BAD_TARGET", "缺少目标盘", 400);
            letter = letter.TrimEnd(':', '\\').ToUpperInvariant();
            if (letter.Length != 1) return HttpResponse.Err("BAD_TARGET", "目标盘字母非法", 400);

            var w = new JsonWriter();
            w.Obj();
            w.Prop("letter").Val(letter);
            try
            {
                var d = new DriveInfo(letter);
                if (!d.IsReady)
                {
                    w.Prop("ok").Val(false);
                    w.Prop("message").Val("目标盘未就绪");
                }
                else if (d.DriveType != DriveType.Fixed)
                {
                    w.Prop("ok").Val(false);
                    w.Prop("message").Val("只能搬到家固定的本地磁盘，U 盘和网络盘不支持");
                }
                else
                {
                    w.Prop("ok").Val(true);
                    w.Prop("fs").Val(d.DriveFormat);
                    w.Prop("total").Val(d.TotalSize);
                    w.Prop("free").Val(d.AvailableFreeSpace);
                    w.Prop("isNtfs").Val(string.Equals(d.DriveFormat, "NTFS", StringComparison.OrdinalIgnoreCase));
                    w.Prop("message").Val("可以搬入");
                }
            }
            catch (Exception ex)
            {
                w.Prop("ok").Val(false);
                w.Prop("message").Val("目标盘不可用：" + ex.Message);
            }
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private HttpResponse MoveExecute(HttpRequest req)
        {
            Tree t = ReadyTree();
            if (t == null) return HttpResponse.Err("NO_SCAN", "尚未完成扫描", 409);

            var body = Json.ParseObject(req.Body);
            string target = Json.Str(body, "target", null);
            if (string.IsNullOrEmpty(target)) return HttpResponse.Err("BAD_TARGET", "缺少目标盘", 400);
            target = target.TrimEnd(':', '\\').ToUpperInvariant();
            if (target.Length != 1) return HttpResponse.Err("BAD_TARGET", "目标盘字母非法", 400);

            string sourceRoot = t.Name(0);
            string selfLetter = sourceRoot.Substring(0, 1).ToUpperInvariant();
            if (target == selfLetter)
                return HttpResponse.Err("SAME_DRIVE", "目标盘就是源盘，搬家没有意义", 400);

            DriveInfo targetDrive;
            try { targetDrive = new DriveInfo(target); }
            catch (Exception ex) { return HttpResponse.Err("BAD_TARGET", ex.Message, 400); }
            if (!targetDrive.IsReady || targetDrive.DriveType != DriveType.Fixed)
                return HttpResponse.Err("BAD_TARGET", "目标必须是就绪的本地固定磁盘", 400);

            var arr = Json.Arr(body, "nodeIds");
            if (arr == null || arr.Count == 0) return HttpResponse.Err("EMPTY", "没有选择任何文件", 400);

            var items = new List<MoveItem>();
            long needed = 0;
            for (int i = 0; i < arr.Count; i++)
            {
                object o = arr[i];
                if (!(o is double)) continue;
                int id = (int)(double)o;
                if (id <= 0 || id >= t.Count) return HttpResponse.Err("BAD_NODE", "节点不在扫描结果中", 400);
                if (t.IsDir(id)) return HttpResponse.Err("IS_DIR", "只能搬文件，不能搬目录", 400);

                string path = t.Path(id);
                if (!Mover.IsMovableExt(path))
                    return HttpResponse.Err("BAD_KIND", "不是可搬家的文件类型：" + path, 400);
                if (Mover.IsApplicationArea(path))
                    return HttpResponse.Err("APP_AREA", "这是程序或系统目录里的文件，不能搬：" + path, 400);
                string deny = Safety.CheckPath(path, false);
                if (deny != null) return HttpResponse.Err("PROTECTED", Cleaner.Explain(deny) + "：" + path, 400);

                var it = new MoveItem();
                it.Node = id;
                it.Path = path;
                it.Name = t.Name(id);
                it.Bytes = t.Size[id];
                it.Kind = Mover.KindOf(path);
                items.Add(it);
                needed += it.Bytes;
            }
            if (items.Count == 0) return HttpResponse.Err("EMPTY", "没有有效的文件", 400);

            long free = targetDrive.AvailableFreeSpace;
            if (needed > (long)(free * 0.98))
            {
                return HttpResponse.Err("NO_SPACE",
                    "目标盘空间不足：需要 " + FmtGb(needed) + "，可用 " + FmtGb(free), 409);
            }

            // 目标路径可以由用户指定；不给就用默认的 <目标盘>:\DiskCleaner
            string targetPath = Json.Str(body, "targetPath", null);
            string targetRoot;
            if (!string.IsNullOrEmpty(targetPath))
            {
                string tp = targetPath.Trim().Trim('"');
                if (tp.IndexOf('"') >= 0) return HttpResponse.Err("BAD_TARGET_PATH", "路径含非法字符", 400);
                if (tp.Length < 3 || !char.IsLetter(tp[0]) || tp[1] != ':')
                    return HttpResponse.Err("BAD_TARGET_PATH", "目标路径必须是绝对路径，例如 D:\\我的文件", 400);
                if (char.ToUpperInvariant(tp[0]).ToString() != target)
                    return HttpResponse.Err("BAD_TARGET_PATH", "目标路径必须位于 " + target + ": 盘上", 400);
                if (File.Exists(tp))
                    return HttpResponse.Err("BAD_TARGET_PATH", "目标路径已存在同名文件", 400);
                targetRoot = tp;
            }
            else
            {
                targetRoot = Path.Combine(target + ":\\", "DiskCleaner");
            }

            bool deleteSource = Json.Bool(body, "deleteSource", true);

            var job = new MoveJob();
            job.JobId = _st.NextMoveJobId();
            job.State = "running";
            lock (_st.Gate) { _st.MoveJobs[job.JobId] = job; }

            var runner = new Thread(delegate()
            {
                try
                {
                    MoveResult result = Mover.Run(items, targetRoot, sourceRoot, job, deleteSource);
                    lock (_st.Gate)
                    {
                        _st.MoveReports[result.ReportId] = result;
                        _st.LastMove = result;
                    }
                }
                catch (Exception ex)
                {
                    job.State = "error";
                    job.Error = ex.Message;
                }
            });
            runner.IsBackground = true;
            runner.Name = "mover";
            runner.Start();

            var w = new JsonWriter();
            w.Obj();
            w.Prop("jobId").Val(job.JobId);
            w.Prop("total").Val(items.Count);
            w.Prop("totalBytes").Val(needed);
            w.Prop("targetRoot").Val(targetRoot);
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private HttpResponse MoveStatus(HttpRequest req)
        {
            string jobId = req.Q("jobId", null);
            MoveJob job;
            lock (_st.Gate)
            {
                if (jobId == null || !_st.MoveJobs.TryGetValue(jobId, out job))
                    return HttpResponse.Err("NO_JOB", "任务不存在", 404);
            }

            var w = new JsonWriter();
            w.Obj();
            w.Prop("state").Val(job.State);
            w.Prop("done").Val(job.Done);
            w.Prop("total").Val(job.Total);
            w.Prop("current").Val(job.Current);
            w.Prop("copiedBytes").Val(Interlocked.Read(ref job.CopiedBytes));
            w.Prop("totalBytes").Val(job.TotalBytes);
            w.Prop("reportId").Val(job.ReportId);
            w.Prop("error").Val(job.Error);
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private HttpResponse MoveReport(HttpRequest req)
        {
            string id = req.Q("reportId", null);
            MoveResult rep;
            lock (_st.Gate)
            {
                if (id != null && _st.MoveReports.TryGetValue(id, out rep)) { }
                else rep = _st.LastMove;
            }
            if (rep == null) return HttpResponse.Err("NO_REPORT", "还没有搬家记录", 404);

            var w = new JsonWriter();
            w.Obj();
            w.Prop("reportId").Val(rep.ReportId);
            w.Prop("copiedBytes").Val(rep.CopiedBytes);
            w.Prop("elapsedMs").Val(rep.ElapsedMs);
            w.Prop("targetRoot").Val(rep.TargetRoot);
            w.Prop("copied").Arr();
            for (int i = 0; i < rep.Copied.Count; i++)
            {
                MovedItem m = rep.Copied[i];
                w.Obj();
                w.Prop("from").Val(m.From);
                w.Prop("to").Val(m.To);
                w.Prop("bytes").Val(m.Bytes);
                w.EndObj();
            }
            w.EndArr();
            w.Prop("failed").Arr();
            EmitFails(w, rep.Failed);
            w.EndArr();
            w.Prop("skipped").Arr();
            EmitFails(w, rep.Skipped);
            w.EndArr();
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        // ------------------------------------------------- 管理员权限


        private HttpResponse Elevation(HttpRequest req)
        {
            var w = new JsonWriter();
            w.Obj();
            w.Prop("isAdmin").Val(Safety.IsElevated());
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        /// <summary>
        /// 以管理员身份重新启动自己。新实例会自己开窗口，当前实例随即退出，
        /// 避免同时跑两个服务、两份扫描状态。
        /// </summary>
        private HttpResponse Elevate(HttpRequest req)
        {
            if (Safety.IsElevated())
            {
                var w0 = new JsonWriter();
                w0.Obj();
                w0.Prop("ok").Val(true);
                w0.Prop("already").Val(true);
                w0.EndObj();
                return HttpResponse.Json(w0.ToString());
            }

            string exe = null;
            try { exe = Process.GetCurrentProcess().MainModule.FileName; }
            catch { }
            if (string.IsNullOrEmpty(exe) || !File.Exists(exe))
                return HttpResponse.Err("ELEVATE_UNAVAILABLE", "找不到程序自身的路径，无法重启", 500);

            HttpServer srv;
            int port;
            lock (_st.Gate) { srv = _st.Server; port = _st.Port; }

            try
            {
                var psi = new ProcessStartInfo(exe);
                psi.UseShellExecute = true;
                psi.Verb = "runas";
                psi.WorkingDirectory = Path.GetDirectoryName(exe);
                // 让新实例接管同一个端口：原来的窗口刷新一下就连上了，
                // 不需要关窗口，也不会出现「提示要关闭但窗口留着」的尴尬。
                if (port > 0) psi.Arguments = "--port " + port + " --no-open";
                Process.Start(psi);
            }
            catch (Win32Exception ex)
            {
                // 1223 = ERROR_CANCELLED，用户在 UAC 弹窗上点了取消
                string msg = ex.NativeErrorCode == 1223
                    ? "你取消了管理员授权，程序仍以普通权限运行"
                    : "无法以管理员身份启动：" + ex.Message;
                return HttpResponse.Err("ELEVATE_DENIED", msg, 403);
            }
            catch (Exception ex)
            {
                return HttpResponse.Err("ELEVATE_FAILED", "无法以管理员身份启动：" + ex.Message, 500);
            }

            // 子进程已在重试绑定，这里立刻释放监听端口。
            // 只停监听，已接受的连接不受影响，本次响应仍能写回。
            if (srv != null) srv.Stop();

            var t = new Thread(delegate()
            {
                Thread.Sleep(1200);
                Environment.Exit(0);
            });
            t.IsBackground = true;
            t.Name = "elevate-exit";
            t.Start();

            var w = new JsonWriter();
            w.Obj();
            w.Prop("ok").Val(true);
            w.Prop("restarting").Val(true);
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        // ------------------------------------------------- 打开文件夹

        /// <summary>
        /// 用资源管理器打开目录（目录则进入，文件则在所在目录选中）。
        /// 只允许打开确实存在的路径，避免变成任意命令执行入口。
        /// </summary>
        private HttpResponse OpenPath(HttpRequest req)
        {
            var body = Json.ParseObject(req.Body);
            string path = Json.Str(body, "path", null);
            if (string.IsNullOrEmpty(path)) return HttpResponse.Err("BAD_REQUEST", "缺少 path", 400);
            if (path.IndexOf('"') >= 0) return HttpResponse.Err("BAD_PATH", "路径含非法字符", 400);

            string full;
            try { full = Path.GetFullPath(path.Trim().Trim('"')); }
            catch (Exception ex) { return HttpResponse.Err("BAD_PATH", ex.Message, 400); }

            bool isDir = Directory.Exists(full);
            bool isFile = File.Exists(full);
            if (!isDir && !isFile) return HttpResponse.Err("NOT_FOUND", "路径不存在：" + full, 404);

            try
            {
                var psi = new ProcessStartInfo("explorer.exe");
                psi.UseShellExecute = false;
                psi.Arguments = isDir ? ("\"" + full + "\"") : ("/select,\"" + full + "\"");
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                return HttpResponse.Err("OPEN_FAILED", "打不开：" + ex.Message, 500);
            }

            var w = new JsonWriter();
            w.Obj();
            w.Prop("ok").Val(true);
            w.Prop("path").Val(full);
            w.Prop("kind").Val(isDir ? "dir" : "file");
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private HttpResponse MakePlan(HttpRequest req)
        {
            Tree t = ReadyTree();
            if (t == null) return HttpResponse.Err("NO_SCAN", "尚未完成扫描", 409);

            var body = Json.ParseObject(req.Body);
            var arr = Json.Arr(body, "nodeIds");
            if (arr == null || arr.Count == 0) return HttpResponse.Err("EMPTY", "没有选择任何项", 400);

            // 只接受数值型节点 id；null / 字符串等脏数据直接丢弃而不是抛 500
            var ids = new List<int>(arr.Count);
            for (int i = 0; i < arr.Count; i++)
            {
                object o = arr[i];
                if (o is double)
                {
                    double d = (double)o;
                    if (d >= 0 && d < int.MaxValue) ids.Add((int)d);
                }
            }
            if (ids.Count == 0) return HttpResponse.Err("BAD_REQUEST", "nodeIds 中没有有效节点", 400);

            RuleSet rules;
            lock (_st.Gate) { rules = _st.Rules; }

            // 回收站配额估算：单项超过配额就注定进不了回收站
            string root = t.Name(0);
            long quota = Cleaner.RecycleQuotaEstimate(root);

            // 逐个指定的「这一项要放回收站」：按建议根节点传，展开后整组生效
            var recycleRoots = new HashSet<int>();
            var recArr = Json.Arr(body, "recycle");
            if (recArr != null)
            {
                for (int i = 0; i < recArr.Count; i++)
                {
                    object ro = recArr[i];
                    if (ro is double)
                    {
                        double rd = (double)ro;
                        if (rd >= 0 && rd < int.MaxValue) recycleRoots.Add((int)rd);
                    }
                }
            }

            string planId = _st.NextPlanId();
            string planRoot;
            DeletePlan plan = Cleaner.BuildPlan(planId, t, rules, ids.ToArray(), quota, recycleRoots, out planRoot);

            lock (_st.Gate) { _st.Plans[planId] = plan; }

            var w = new JsonWriter();
            w.Obj();
            w.Prop("planId").Val(plan.Id);
            w.Prop("totalBytes").Val(plan.TotalBytes);
            w.Prop("permanentBytes").Val(plan.PermanentBytes);
            w.Prop("recycleQuota").Val(quota);
            w.Prop("recycleUsed").Val(Cleaner.RecycleBinSize(root));
            w.Prop("blocked").Arr();
            for (int i = 0; i < plan.Blocked.Count; i++)
            {
                BlockedItem b = plan.Blocked[i];
                w.Obj();
                w.Prop("nodeId").Val(b.Node);
                w.Prop("path").Val(b.Path);
                w.Prop("reason").Val(b.Reason);
                w.Prop("message").Val(b.Message);
                w.EndObj();
            }
            w.EndArr();
            w.Prop("items").Arr();
            for (int i = 0; i < plan.Items.Count; i++)
            {
                PlanItem it = plan.Items[i];
                w.Obj();
                w.Prop("nodeId").Val(it.Node);
                w.Prop("path").Val(it.Path);
                w.Prop("bytes").Val(it.Bytes);
                w.Prop("mode").Val(it.Mode);
                w.Prop("tier").Val(it.Tier);
                w.Prop("isDir").Val(it.IsDir);
                w.EndObj();
            }
            w.EndArr();
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private HttpResponse Execute(HttpRequest req)
        {
            var body = Json.ParseObject(req.Body);
            string planId = Json.Str(body, "planId", null);
            string token = Json.Str(body, "confirmToken", null);
            bool dryRun = Json.Bool(body, "dryRun", false);
            // 全部走回收站：慢很多（约 21 ms/项）但可以反悔；默认只把用户文件送回收站
            bool allToRecycle = Json.Bool(body, "allToRecycle", false);

            if (planId == null) return HttpResponse.Err("BAD_REQUEST", "缺少 planId", 400);
            if (token != planId) return HttpResponse.Err("NOT_CONFIRMED", "确认令牌不匹配", 400);

            DeletePlan plan;
            lock (_st.Gate)
            {
                if (!_st.Plans.TryGetValue(planId, out plan))
                    return HttpResponse.Err("NO_PLAN", "计划不存在或已过期", 404);
            }

            var job = new ExecuteJob();
            job.JobId = _st.NextJobId();
            job.State = "running";
            job.Total = plan.Items.Count;
            lock (_st.Gate) { _st.Jobs[job.JobId] = job; }

            var t = new Thread(delegate()
            {
                try
                {
                    DeleteReport report = Cleaner.ExecuteOnSta(plan, job, dryRun, allToRecycle);
                    lock (_st.Gate)
                    {
                        _st.Reports[report.ReportId] = report;
                        _st.LastReport = report;
                        _st.Plans.Remove(planId);
                    }
                }
                catch (Exception ex)
                {
                    job.State = "error";
                    job.Error = ex.Message;
                }
            });
            t.IsBackground = true;
            t.Name = "executor";
            t.Start();

            var w = new JsonWriter();
            w.Obj(); w.Prop("jobId").Val(job.JobId); w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private HttpResponse ExecuteStatus(HttpRequest req)
        {
            string jobId = req.Q("jobId", null);
            ExecuteJob job;
            lock (_st.Gate)
            {
                if (jobId == null || !_st.Jobs.TryGetValue(jobId, out job))
                    return HttpResponse.Err("NO_JOB", "任务不存在", 404);
            }

            var w = new JsonWriter();
            w.Obj();
            w.Prop("state").Val(job.State);
            w.Prop("phase").Val(job.Phase);
            w.Prop("done").Val(job.Done);
            w.Prop("total").Val(job.Total);
            w.Prop("freedBytes").Val(job.FreedBytes);
            w.Prop("current").Val(job.Current);
            w.Prop("reportId").Val(job.ReportId);
            w.Prop("error").Val(job.Error);
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private HttpResponse GetReport(HttpRequest req)
        {
            string reportId = req.Q("reportId", null);
            DeleteReport report;
            lock (_st.Gate)
            {
                if ((reportId == null || !_st.Reports.TryGetValue(reportId, out report)))
                    report = _st.LastReport;
            }
            if (report == null) return HttpResponse.Err("NO_REPORT", "还没有清理记录", 404);

            var w = new JsonWriter();
            w.Obj();
            w.Prop("reportId").Val(report.ReportId);
            w.Prop("freedBytes").Val(report.FreedBytes);
            w.Prop("elapsedMs").Val(report.ElapsedMs);
            w.Prop("deleted").Arr();
            for (int i = 0; i < report.Deleted.Count; i++)
            {
                DeletedItem d = report.Deleted[i];
                w.Obj(); w.Prop("path").Val(d.Path); w.Prop("bytes").Val(d.Bytes); w.Prop("mode").Val(d.Mode); w.EndObj();
            }
            w.EndArr();
            w.Prop("skipped").Arr();
            EmitFails(w, report.Skipped);
            w.EndArr();
            w.Prop("failed").Arr();
            EmitFails(w, report.Failed);
            w.EndArr();
            w.EndObj();
            return HttpResponse.Json(w.ToString());
        }

        private static void EmitFails(JsonWriter w, List<FailedItem> list)
        {
            for (int i = 0; i < list.Count; i++)
            {
                FailedItem f = list[i];
                w.Obj();
                w.Prop("path").Val(f.Path);
                w.Prop("reason").Val(f.Reason);
                w.Prop("code").Val(f.Code);
                w.Prop("message").Val(f.Message);
                w.EndObj();
            }
        }

        private HttpResponse Export(HttpRequest req)
        {
            DeleteReport report;
            lock (_st.Gate) { report = _st.LastReport; }
            if (report == null) return HttpResponse.Err("NO_REPORT", "还没有清理记录", 404);

            string format = req.Q("format", "json");
            if (format == "csv")
            {
                var sb = new StringBuilder();
                sb.AppendLine("状态,路径,字节,方式/原因,说明");
                for (int i = 0; i < report.Deleted.Count; i++)
                {
                    DeletedItem d = report.Deleted[i];
                    sb.AppendLine("已删除," + Csv(d.Path) + "," + d.Bytes + "," + d.Mode + ",");
                }
                for (int i = 0; i < report.Skipped.Count; i++)
                {
                    FailedItem f = report.Skipped[i];
                    sb.AppendLine("已跳过," + Csv(f.Path) + ",0," + f.Reason + "," + Csv(f.Message));
                }
                for (int i = 0; i < report.Failed.Count; i++)
                {
                    FailedItem f = report.Failed[i];
                    sb.AppendLine("失败," + Csv(f.Path) + ",0," + f.Reason + "," + Csv(f.Message));
                }
                byte[] bytes = Encoding.UTF8.GetBytes(sb.ToString());
                return HttpResponse.File(bytes, "text/csv; charset=utf-8", "report.csv");
            }

            return GetReport(req);
        }

        private static string Csv(string s)
        {
            if (s == null) return "";
            if (s.IndexOf(',') >= 0 || s.IndexOf('"') >= 0 || s.IndexOf('\n') >= 0)
                return "\"" + s.Replace("\"", "\"\"") + "\"";
            return s;
        }

        // -------------------------------------------------------------- 静态文件

        private readonly Dictionary<string, string> _mime = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { ".html", "text/html; charset=utf-8" },
            { ".js", "application/javascript; charset=utf-8" },
            { ".mjs", "application/javascript; charset=utf-8" },
            { ".css", "text/css; charset=utf-8" },
            { ".json", "application/json; charset=utf-8" },
            { ".svg", "image/svg+xml" },
            { ".png", "image/png" },
            { ".ico", "image/x-icon" },
            { ".woff2", "font/woff2" },
        };

        private HttpResponse ServeStatic(string rel)
        {
            if (string.IsNullOrEmpty(rel)) rel = "index.html";
            rel = rel.Replace('/', '\\');
            if (rel.IndexOf("..", StringComparison.Ordinal) >= 0)
                return HttpResponse.Err("FORBIDDEN", "非法路径", 403);

            string baseDir = Path.GetFullPath(_st.UiDir);
            string full = Path.GetFullPath(Path.Combine(baseDir, rel));
            if (!full.StartsWith(baseDir, StringComparison.OrdinalIgnoreCase))
                return HttpResponse.Err("FORBIDDEN", "越界访问", 403);

            if (!File.Exists(full)) return HttpResponse.Err("NOT_FOUND", "文件不存在: " + rel, 404);

            string ext = Path.GetExtension(full);
            string mime;
            if (!_mime.TryGetValue(ext, out mime)) mime = "application/octet-stream";
            return HttpResponse.File(File.ReadAllBytes(full), mime, null);
        }
    }
}
