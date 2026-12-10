using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using DiskCleaner.Scan;

namespace DiskCleaner.Rules
{
    public static class Tier
    {
        public const string Safe = "safe";
        public const string Optional = "optional";
        public const string Forbidden = "forbidden";
        public const string Unknown = "unknown";
    }

    public sealed class Rule
    {
        public string Id;
        public string TierValue = Tier.Unknown;
        public string Label = "";
        public string Warn = "";
        public string Regen = "";
        public string Estimate = "";
        public bool RequiresAdmin;
        public int MinAgeDays;
        public string Search = "walk.files";
        public string[] Paths = new string[0];
        public string[] Exclude = new string[0];
        public string Reason = "";

        /// <summary>展开 %VAR% 与 ~ 之后的绝对路径模式。</summary>
        public string[] Expand()
        {
            var list = new List<string>(Paths.Length);
            for (int i = 0; i < Paths.Length; i++)
            {
                string p = Paths[i];
                if (p == null) continue;
                p = Environment.ExpandEnvironmentVariables(p);
                if (p.StartsWith("~"))
                {
                    string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                    p = home + p.Substring(1);
                }
                if (p.Length == 0) continue;
                p = p.Replace('/', '\\');
                while (p.Length > 3 && p.EndsWith("\\")) p = p.Substring(0, p.Length - 1);
                list.Add(p);
            }
            return list.ToArray();
        }
    }

    /// <summary>一条命中：规则命中了树里的某个节点，该节点是清理建议的最小单位。</summary>
    public sealed class Hit
    {
        public int Node;
        public int RuleIndex;
    }

    public sealed class RuleSet
    {
        public readonly List<Rule> Rules = new List<Rule>();
        public readonly Dictionary<string, int> ById = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);

        /// <summary>每个节点命中的规则下标，-1 表示未命中。</summary>
        public int[] RuleOf;
        public readonly List<Hit> Hits = new List<Hit>();

        public static RuleSet Load(string path)
        {
            var set = new RuleSet();
            if (!File.Exists(path)) return set;

            string text = File.ReadAllText(path, Encoding.UTF8);
            var root = Json.Parse(text) as Dictionary<string, object>;
            if (root == null) return set;

            var arr = Json.Arr(root, "rules");
            if (arr == null) return set;

            foreach (object o in arr)
            {
                var d = o as Dictionary<string, object>;
                if (d == null) continue;
                var r = new Rule();
                r.Id = Json.Str(d, "id", "");
                if (r.Id.Length == 0) continue;
                r.TierValue = Json.Str(d, "tier", Tier.Unknown);
                r.Label = Json.Str(d, "label", r.Id);
                r.Warn = Json.Str(d, "warn", "");
                r.Regen = Json.Str(d, "regen", "");
                r.Estimate = Json.Str(d, "estimate", "");
                r.Reason = Json.Str(d, "reason", "");
                r.RequiresAdmin = Json.Bool(d, "requiresAdmin", false);
                r.MinAgeDays = (int)Json.Long(d, "minAgeDays", 0);
                r.Search = Json.Str(d, "search", "walk.files");
                r.Paths = Strings(d, "paths");
                r.Exclude = Strings(d, "exclude");

                set.ById[r.Id] = set.Rules.Count;
                set.Rules.Add(r);
            }
            return set;
        }

        private static string[] Strings(Dictionary<string, object> d, string key)
        {
            var arr = Json.Arr(d, key);
            if (arr == null) return new string[0];
            var list = new List<string>(arr.Count);
            for (int i = 0; i < arr.Count; i++)
            {
                string s = arr[i] as string;
                if (s != null) list.Add(s);
            }
            return list.ToArray();
        }

        /// <summary>
        /// 把规则套到树上。每个规则路径解析成节点后标记整个子树，
        /// 命中根记入 Hits 作为清理建议项。先到先得，避免嵌套规则重复计量。
        /// </summary>
        public void Apply(Tree tree)
        {
            RuleOf = new int[tree.Count];
            for (int i = 0; i < RuleOf.Length; i++) RuleOf[i] = -1;
            Hits.Clear();

            for (int ri = 0; ri < Rules.Count; ri++)
            {
                Rule rule = Rules[ri];
                string[] patterns = rule.Expand();
                for (int pi = 0; pi < patterns.Length; pi++)
                {
                    string pat = patterns[pi];
                    if (HasWildcard(pat)) ApplyGlob(tree, ri, rule, pat);
                    else ApplyLiteral(tree, ri, rule, pat);
                }
            }

            DedupeHits();
        }

        /// <summary>
        /// 同一条规则的不同路径可能解析到同一个目录（%TEMP% 与 %LOCALAPPDATA%\Temp 就是同一个），
        /// 不同规则也可能重叠。按节点去重，保留先命中的那条，否则建议列表会把同一份空间报两次。
        /// </summary>
        private void DedupeHits()
        {
            var seen = new HashSet<int>();
            var kept = new List<Hit>(Hits.Count);
            for (int i = 0; i < Hits.Count; i++)
            {
                if (seen.Add(Hits[i].Node)) kept.Add(Hits[i]);
            }
            Hits.Clear();
            Hits.AddRange(kept);
        }

        private static bool HasWildcard(string p)
        {
            return p.IndexOf('*') >= 0 || p.IndexOf('?') >= 0;
        }

        private void ApplyLiteral(Tree tree, int ri, Rule rule, string path)
        {
            int node = Resolve(tree, path);
            if (node < 0) return;

            string search = rule.Search;
            if (search == "walk.top")
            {
                MarkSubtree(tree, ri, rule, node, true, true);
            }
            else if (search == "walk.all")
            {
                MarkSubtree(tree, ri, rule, node, false, true);
            }
            else if (search == "walk.files")
            {
                MarkSubtree(tree, ri, rule, node, false, false);
            }
            else // file：只标这个节点本身
            {
                if (RuleOf[node] < 0 && !Excluded(rule, path))
                {
                    RuleOf[node] = ri;
                    Hits.Add(new Hit { Node = node, RuleIndex = ri });
                }
            }
        }

        private void ApplyGlob(Tree tree, int ri, Rule rule, string pattern)
        {
            // 取第一个通配符之前的最长字面前缀定位起点，再在子树里按全路径匹配
            int star = pattern.IndexOfAny(new char[] { '*', '?' });
            string prefix = pattern.Substring(0, star);
            int cut = prefix.LastIndexOf('\\');
            string baseDir = cut > 0 ? prefix.Substring(0, cut) : prefix;
            int start = Resolve(tree, baseDir);
            if (start < 0) return;

            var stack = new Stack<int>();
            stack.Push(start);
            while (stack.Count > 0)
            {
                int n = stack.Pop();
                string p = tree.Path(n);
                if (GlobMatch(pattern, p, true))
                {
                    if (RuleOf[n] < 0 && !Excluded(rule, p))
                    {
                        RuleOf[n] = ri;
                        Hits.Add(new Hit { Node = n, RuleIndex = ri });
                    }
                }
                for (int c = tree.FirstChild[n]; c >= 0; c = tree.NextSibling[c]) stack.Push(c);
            }
        }

        /// <summary>
        /// 标记子树。清理建议以子树根为一个计量单位（删掉的是里面全部内容），
        /// 分类标记则按 includeDirs 落到具体节点上。
        /// </summary>
        private void MarkSubtree(Tree tree, int ri, Rule rule, int root, bool includeRoot, bool includeDirs)
        {
            bool hasExclude = rule.Exclude.Length > 0;

            if (RuleOf[root] < 0 && (!hasExclude || !Excluded(rule, tree.Path(root))))
            {
                Hits.Add(new Hit { Node = root, RuleIndex = ri });
            }

            var stack = new Stack<int>();
            if (includeRoot) stack.Push(root);
            for (int c = tree.FirstChild[root]; c >= 0; c = tree.NextSibling[c]) stack.Push(c);

            while (stack.Count > 0)
            {
                int n = stack.Pop();
                bool isDir = tree.IsDir(n);
                bool eligible = includeDirs || !isDir;

                if (eligible && RuleOf[n] < 0)
                {
                    if (!hasExclude || !Excluded(rule, tree.Path(n))) RuleOf[n] = ri;
                }

                for (int c = tree.FirstChild[n]; c >= 0; c = tree.NextSibling[c]) stack.Push(c);
            }
        }

        private bool Excluded(Rule rule, string path)
        {
            return MatchesAnyExclude(rule, path);
        }

        /// <summary>公开的排除匹配，计划生成时也要用同一套判据，否则分级与清理会不一致。</summary>
        public static bool MatchesAnyExclude(Rule rule, string path)
        {
            if (rule == null || rule.Exclude == null) return false;
            for (int i = 0; i < rule.Exclude.Length; i++)
            {
                string pat = Environment.ExpandEnvironmentVariables(rule.Exclude[i]).Replace('/', '\\');
                if (pat.IndexOf('\\') < 0)
                {
                    // 只有文件名模式，如 *.log
                    string name = System.IO.Path.GetFileName(path);
                    if (GlobMatch(pat, name, false)) return true;
                }
                else if (GlobMatch(pat, path, true)) return true;
            }
            return false;
        }

        /// <summary>按路径解析到树节点，逐段名匹配。找不到返回 -1。</summary>
        public static int Resolve(Tree tree, string fullPath)
        {
            if (string.IsNullOrEmpty(fullPath)) return -1;
            string rootName = tree.Name(0);          // 形如 "C:\" 或 "C:\Users\"
            string norm = fullPath.Replace('/', '\\');
            while (norm.Length > 3 && norm.EndsWith("\\")) norm = norm.Substring(0, norm.Length - 1);

            string rootNorm = rootName;
            while (rootNorm.Length > 3 && rootNorm.EndsWith("\\")) rootNorm = rootNorm.Substring(0, rootNorm.Length - 1);
            if (!norm.StartsWith(rootNorm, StringComparison.OrdinalIgnoreCase)) return -1;

            string rest = norm.Length > rootNorm.Length ? norm.Substring(rootNorm.Length) : "";
            rest = rest.TrimStart('\\');
            if (rest.Length == 0) return 0;

            int cur = 0;
            string[] segs = rest.Split('\\');
            for (int s = 0; s < segs.Length; s++)
            {
                string want = segs[s];
                if (want.Length == 0) continue;
                int found = -1;
                for (int c = tree.FirstChild[cur]; c >= 0; c = tree.NextSibling[c])
                {
                    if (string.Equals(tree.Name(c), want, StringComparison.OrdinalIgnoreCase)) { found = c; break; }
                }
                if (found < 0) return -1;
                cur = found;
            }
            return cur;
        }

        /// <summary>通配符匹配，支持 * 与 ?（* 在 caseInsensitive 时忽略大小写）。</summary>
        public static bool GlobMatch(string pattern, string text, bool caseInsensitive)
        {
            if (pattern == null) return false;
            if (strcmp(pattern, text, caseInsensitive) && pattern.IndexOf('*') < 0 && pattern.IndexOf('?') < 0) return true;

            int p = 0, t = 0, starP = -1, starT = 0;
            while (t < text.Length)
            {
                if (p < pattern.Length && (pattern[p] == '?' || Lc(pattern[p]) == Lc(text[t])))
                {
                    p++; t++;
                }
                else if (p < pattern.Length && pattern[p] == '*')
                {
                    starP = p; starT = t; p++;
                }
                else if (starP >= 0)
                {
                    p = starP + 1; t = ++starT;
                }
                else return false;
            }
            while (p < pattern.Length && pattern[p] == '*') p++;
            return p == pattern.Length;
        }

        private static bool strcmp(string a, string b, bool ci)
        {
            return string.Equals(a, b, ci ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);
        }

        private static char Lc(char c)
        {
            // 只在盘符/路径这类 ASCII 上做折叠，中文原样比较
            if (c >= 'A' && c <= 'Z') return (char)(c + 32);
            return c;
        }
    }
}
