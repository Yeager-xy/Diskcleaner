using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using DiskCleaner.Scan;

namespace DiskCleaner
{
    internal static class Program
    {
        /// <summary>卸载/退出用的命名事件，跨进程通知正在运行的实例收工。</summary>
        private const string ShutdownEventName = @"Local\DiskCleaner.Shutdown.1A2B";

        private static int Main(string[] args)
        {
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }

            // 卸载程序用它通知正在运行的实例退出，否则卸载时文件被占用删不掉
            if (args.Length >= 1 && args[0] == "--shutdown")
            {
                try
                {
                    EventWaitHandle ev;
                    if (EventWaitHandle.TryOpenExisting(ShutdownEventName, out ev))
                    {
                        ev.Set();
                        ev.Dispose();
                        Thread.Sleep(1500);
                    }
                }
                catch { }
                return 0;
            }

            bool selftest = args.Length >= 1 && args[0] == "--selftest";
            bool wantConsole = selftest;
            for (int i = 0; i < args.Length; i++)
                if (args[i] == "--console") wantConsole = true;

            // 双击或从快捷方式启动时，会临时分配一个控制台黑窗。这里把它藏起来，
            // 但只在控制台归我们自己所有时藏——从 cmd 里启动时藏掉会把用户的窗口也藏了。
            if (!wantConsole) HideOwnConsole();

            if (selftest)
            {
                string target = args.Length >= 2 ? args[1] : @"C:\";
                return SelfTest(target);
            }

            if (!CheckEnvironment()) return 3;

            int port = 0;
            bool noOpen = false;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--port" && i + 1 < args.Length) int.TryParse(args[i + 1], out port);
                if (args[i] == "--no-open") noOpen = true;
            }

            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            var state = new AppState();
            state.UiDir = ResolveUiDir(baseDir);
            state.RulesPath = ResolveRulesPath(baseDir);

            if (state.UiDir == null)
            {
                Console.WriteLine("找不到界面目录（ui/index.html）");
                Console.WriteLine("请先运行 build.ps1");
                return 2;
            }

            var api = new Api(state);
            var server = new HttpServer(port, api.Handle);

            // 提权重启时新实例要接管旧实例的端口，两个进程会有短暂交叠，
            // 所以这里重试若干次而不是一次失败就放弃。
            bool started = false;
            int attempts = port > 0 ? 40 : 1;
            for (int i = 0; i < attempts && !started; i++)
            {
                try { server.Start(); started = true; }
                catch (System.Net.Sockets.SocketException)
                {
                    if (i == attempts - 1) break;
                    System.Threading.Thread.Sleep(200);
                }
            }

            if (!started)
            {
                // 端口始终没抢到：退回随机端口，并且必须开窗口，否则用户看不到界面
                server = new HttpServer(0, api.Handle);
                server.Start();
                noOpen = false;
                Console.WriteLine("原端口被占用，已改用随机端口。");
            }

            state.Server = server;
            state.Port = server.Port;

            Console.WriteLine("");
            Console.WriteLine("  DiskCleaner  " + server.Url);
            Console.WriteLine("  规则文件     " + (File.Exists(state.RulesPath) ? state.RulesPath : "缺失"));
            Console.WriteLine("  管理员权限   " + (Clean.Safety.IsElevated() ? "是（可清理系统目录）" : "否（系统目录会跳过）"));
            Console.WriteLine("");
            Console.WriteLine("  关闭此窗口即退出。");
            Console.WriteLine("");

            if (!noOpen) OpenUi(server.Url);

            var quit = new ManualResetEvent(false);
            Console.CancelKeyPress += delegate(object s, ConsoleCancelEventArgs e) { e.Cancel = true; quit.Set(); };

            // 监听卸载程序发来的退出信号；同时每秒确认控制台没被关掉
            EventWaitHandle shutdown = null;
            try
            {
                shutdown = new EventWaitHandle(false, EventResetMode.ManualReset, ShutdownEventName);
            }
            catch { }

            var waits = shutdown == null
                ? new WaitHandle[] { quit }
                : new WaitHandle[] { quit, shutdown };
            while (WaitHandle.WaitAny(waits, 1000) == WaitHandle.WaitTimeout) { }

            server.Stop();
            return 0;
        }

        /// <summary>
        /// bin\ui 是 build 时复制的产物，开发中改 UI 会立刻比它新。
        /// 两个候选都看一下，取 index.html 较新的那个，免得每次改前端都要重新构建。
        /// </summary>
        private static string ResolveUiDir(string baseDir)
        {
            string[] candidates = new string[]
            {
                Path.Combine(baseDir, "ui"),
                Path.GetFullPath(Path.Combine(baseDir, "..", "ui")),
            };

            string best = null;
            DateTime bestTime = DateTime.MinValue;
            for (int i = 0; i < candidates.Length; i++)
            {
                string indexPath = Path.Combine(candidates[i], "index.html");
                if (!File.Exists(indexPath)) continue;
                DateTime t = File.GetLastWriteTimeUtc(indexPath);
                if (t > bestTime) { bestTime = t; best = candidates[i]; }
            }
            return best;
        }

        private static string ResolveRulesPath(string baseDir)
        {
            string a = Path.Combine(baseDir, "rules", "rules.json");
            string b = Path.GetFullPath(Path.Combine(baseDir, "..", "rules", "rules.json"));
            if (File.Exists(a) && File.Exists(b))
                return File.GetLastWriteTimeUtc(a) >= File.GetLastWriteTimeUtc(b) ? a : b;
            if (File.Exists(a)) return a;
            return b;
        }

        // ------------------------------------------------- 运行环境

        [DllImport("kernel32.dll")] private static extern IntPtr GetConsoleWindow();
        [DllImport("kernel32.dll")] private static extern uint GetConsoleProcessList(uint[] list, uint count);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        /// <summary>
        /// 藏掉系统为本次启动新分配的控制台窗口。
        /// 只在控制台上只有本进程时动手——从 cmd 里启动时控制台归用户，藏了会连命令行一起消失。
        /// </summary>
        private static void HideOwnConsole()
        {
            try
            {
                IntPtr h = GetConsoleWindow();
                if (h == IntPtr.Zero) return;
                var pids = new uint[8];
                uint n = GetConsoleProcessList(pids, (uint)pids.Length);
                if (n > 1) return;
                ShowWindow(h, 0);
            }
            catch { }
        }

        private static void Alert(string text)
        {
            try
            {
                System.Windows.Forms.MessageBox.Show(text, "DiskCleaner",
                    System.Windows.Forms.MessageBoxButtons.OK,
                    System.Windows.Forms.MessageBoxIcon.Warning);
            }
            catch
            {
                try { Console.WriteLine(text); } catch { }
            }
        }

        private static string RegString(string path, string name)
        {
            try
            {
                using (var k = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(path))
                {
                    if (k == null) return null;
                    object v = k.GetValue(name);
                    return v == null ? null : v.ToString();
                }
            }
            catch { return null; }
        }

        /// <summary>
        /// 启动前检查运行环境。Win10 1809 是 DirectoryInfo 扩展类与 .NET 4.7.2 的实际下限，
        /// 更老的系统上程序会以看不懂的方式失败，不如直接说清楚。
        /// </summary>
        private static bool CheckEnvironment()
        {
            string majorStr = RegString(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion", "CurrentMajorVersionNumber");
            string buildStr = RegString(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion", "CurrentBuildNumber");

            int major = 0, build = 0;
            int.TryParse(majorStr, out major);
            int.TryParse(buildStr, out build);

            if (major < 10 || (major == 10 && build > 0 && build < 17763))
            {
                Alert("本程序需要 Windows 10 1809 或更新的系统。\r\n\r\n"
                    + "当前系统版本过低（内部版本 " + (buildStr == null ? "未知" : buildStr) + "）。\r\n"
                    + "请先通过 Windows 更新升级系统后再运行。\r\n\r\n"
                    + "本软件开源免费，不需要付费购买。");
                return false;
            }

            int release = 0;
            int.TryParse(RegString(@"SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full", "Release"), out release);
            if (release > 0 && release < 461808)
            {
                Alert("本程序需要 .NET Framework 4.7.2 或更高版本。\r\n\r\n"
                    + "请从这里安装后重试：\r\n"
                    + "https://dotnet.microsoft.com/download/dotnet-framework\r\n\r\n"
                    + "本软件开源免费，不需要付费购买。");
                return false;
            }

            return true;
        }

        private static void OpenUi(string url)
        {
            try
            {
                // 界面用的是 ES 模块，IE 跑不了。优先 Edge，其次 Chrome；
                // 都没有才退回默认浏览器（会是手机上那种「打不开」的结果，但至少给了机会）。
                string browser = FindBrowser();
                if (browser != null)
                {
                    var psi = new ProcessStartInfo(browser);
                    psi.Arguments = "--app=" + url + " --window-size=1500,950";
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                    return;
                }
            }
            catch { }

            try
            {
                var psi = new ProcessStartInfo(url);
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                Console.WriteLine("无法自动打开窗口，请手动访问 " + url + " (" + ex.Message + ")");
            }
        }

        private static string FindBrowser()
        {
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

            string[] candidates = new string[]
            {
                // Edge（Win10 2020 年起随系统更新自动安装）
                Path.Combine(pf86, @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(pf, @"Microsoft\Edge\Application\msedge.exe"),
                // Chrome（部分机器只装了它）
                Path.Combine(pf, @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(pf86, @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(local, @"Google\Chrome\Application\chrome.exe"),
            };
            for (int i = 0; i < candidates.Length; i++)
                if (!string.IsNullOrEmpty(candidates[i]) && File.Exists(candidates[i])) return candidates[i];
            return null;
        }

        // ------------------------------------------------------------- 自检

        private static string Fmt(long bytes)
        {
            double v = bytes;
            string[] units = { "B", "KB", "MB", "GB", "TB" };
            int u = 0;
            while (v >= 1024 && u < units.Length - 1) { v /= 1024; u++; }
            return v.ToString("0.##", CultureInfo.InvariantCulture) + " " + units[u];
        }

        private static int SelfTest(string target)
        {
            if (!target.EndsWith("\\")) target += "\\";
            if (!Directory.Exists(target))
            {
                Console.WriteLine("目录不存在: " + target);
                return 2;
            }

            bool forceWalk = false;
            string[] allArgs = Environment.GetCommandLineArgs();
            for (int i = 0; i < allArgs.Length; i++)
                if (allArgs[i] == "walk") forceWalk = true;

            Console.WriteLine("扫描: " + target);
            var job = new ScanJob(target);
            job.Tree = new Tree(target);
            job.State = "scanning";

            var sw = Stopwatch.StartNew();
            bool usedMft = false;
            if (!forceWalk && Clean.Safety.IsElevated())
            {
                string mftReason;
                usedMft = Scan.Mft.TryScan(job, out mftReason);
                if (!usedMft) Console.WriteLine("MFT 不可用: " + mftReason + "  -> 回退目录遍历");
            }
            if (!usedMft) Walker.Scan(job);
            job.Tree.Aggregate();
            sw.Stop();

            Tree t = job.Tree;
            Console.WriteLine("引擎      : " + (usedMft ? "MFT 直读" : "目录遍历"));
            Console.WriteLine("耗时      : " + sw.ElapsedMilliseconds + " ms");
            Console.WriteLine("节点      : " + t.Count.ToString("N0", CultureInfo.InvariantCulture));
            Console.WriteLine("文件      : " + t.TotalFiles.ToString("N0", CultureInfo.InvariantCulture));
            Console.WriteLine("目录      : " + t.TotalDirs.ToString("N0", CultureInfo.InvariantCulture));
            Console.WriteLine("逻辑大小  : " + Fmt(t.Size[0]));
            Console.WriteLine("磁盘占用  : " + Fmt(t.Alloc[0]));
            Console.WriteLine("不可读    : " + job.Unreadable);
            Console.WriteLine("重解析跳过: " + job.ReparseSkipped);
            Console.WriteLine("硬链接去重: " + job.DedupedLinks + " 个, 少算 " + Fmt(job.DedupedBytes));

            string rulesPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "rules", "rules.json");
            if (File.Exists(rulesPath))
            {
                var rules = Rules.RuleSet.Load(rulesPath);
                var sw2 = Stopwatch.StartNew();
                rules.Apply(t);
                sw2.Stop();
                Console.WriteLine();
                Console.WriteLine("规则      : " + rules.Rules.Count + " 条, 命中 " + rules.Hits.Count
                    + " 项, 用时 " + sw2.ElapsedMilliseconds + " ms");

                int safe = 0, opt = 0, forb = 0;
                long safeBytes = 0, optBytes = 0;
                for (int i = 0; i < rules.Hits.Count; i++)
                {
                    var h = rules.Hits[i];
                    string tier = rules.Rules[h.RuleIndex].TierValue;
                    long b = t.Size[h.Node];
                    if (tier == "safe") { safe++; safeBytes += b; }
                    else if (tier == "optional") { opt++; optBytes += b; }
                    else if (tier == "forbidden") forb++;
                }
                Console.WriteLine("  建议删除 : " + safe + " 项, " + Fmt(safeBytes));
                Console.WriteLine("  可选删除 : " + opt + " 项, " + Fmt(optBytes));
                Console.WriteLine("  禁止删除 : " + forb + " 项");
                Console.WriteLine();
                Console.WriteLine("前 12 条建议:");
                var list = new System.Collections.Generic.List<Rules.Hit>(rules.Hits);
                list.Sort(delegate(Rules.Hit a, Rules.Hit b) { return t.Size[b.Node].CompareTo(t.Size[a.Node]); });
                int shown = 0;
                for (int i = 0; i < list.Count && shown < 12; i++)
                {
                    var h = list[i];
                    var r = rules.Rules[h.RuleIndex];
                    if (r.TierValue == "forbidden") continue;
                    Console.WriteLine("  [" + r.TierValue + "] " + Fmt(t.Size[h.Node]).PadLeft(10)
                        + "  " + r.Label + "  " + t.Path(h.Node));
                    shown++;
                }
            }

            Console.WriteLine();
            Console.WriteLine("最大的 12 个文件 (逻辑 / 磁盘占用):");
            int[] big = t.LargestFiles(12);
            for (int i = 0; i < big.Length; i++)
            {
                Console.WriteLine("  " + Fmt(t.Size[big[i]]).PadLeft(10) + " / "
                    + Fmt(t.Alloc[big[i]]).PadLeft(10) + "  " + t.Path(big[i]));
            }

            return 0;
        }
    }
}
