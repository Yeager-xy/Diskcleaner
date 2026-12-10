using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace DiskCleaner
{
    /// <summary>
    /// 极简 JSON 写出器。不依赖 System.Web.Extensions，避免框架 DLL 加载问题。
    /// 用法：
    ///   var w = new JsonWriter();
    ///   w.Obj(); w.Prop("a").Val(1); w.EndObj();
    ///   string s = w.ToString();
    /// </summary>
    public sealed class JsonWriter
    {
        private readonly StringBuilder _sb = new StringBuilder(4096);
        /// <summary>每个容器的「是否已写过元素」标记，栈顶即当前容器。</summary>
        private readonly List<bool> _has = new List<bool>();
        /// <summary>刚写过一个键名，接下来的值不能加逗号。</summary>
        private bool _afterKey;

        /// <summary>
        /// 所有「写一个元素」的入口都先过这里：负责决定要不要补逗号。
        /// 容器首个元素不加，其余加；紧跟键名的值不加。
        /// </summary>
        private void BeforeItem()
        {
            if (_afterKey) { _afterKey = false; return; }
            if (_has.Count == 0) return;
            int t = _has.Count - 1;
            if (_has[t]) _sb.Append(',');
            else _has[t] = true;
        }

        public JsonWriter Obj()
        {
            BeforeItem();
            _sb.Append('{');
            _has.Add(false);
            return this;
        }

        public JsonWriter EndObj()
        {
            _sb.Append('}');
            if (_has.Count > 0) _has.RemoveAt(_has.Count - 1);
            return this;
        }

        public JsonWriter Arr()
        {
            BeforeItem();
            _sb.Append('[');
            _has.Add(false);
            return this;
        }

        public JsonWriter EndArr()
        {
            _sb.Append(']');
            if (_has.Count > 0) _has.RemoveAt(_has.Count - 1);
            return this;
        }

        /// <summary>写对象键名，必须紧跟一个值。</summary>
        public JsonWriter Prop(string name)
        {
            BeforeItem();
            AppendString(name);
            _sb.Append(':');
            _afterKey = true;
            return this;
        }

        public JsonWriter Val(string s)
        {
            BeforeItem();
            if (s == null) _sb.Append("null"); else AppendString(s);
            return this;
        }

        public JsonWriter Val(long v)
        {
            BeforeItem();
            _sb.Append(v.ToString(CultureInfo.InvariantCulture));
            return this;
        }

        public JsonWriter Val(int v) { return Val((long)v); }

        /// <summary>带两位小数的浮点，用于百分比。</summary>
        public JsonWriter ValD(double v)
        {
            BeforeItem();
            if (double.IsNaN(v) || double.IsInfinity(v)) _sb.Append('0');
            else _sb.Append(v.ToString("0.##", CultureInfo.InvariantCulture));
            return this;
        }

        public JsonWriter Val(bool v)
        {
            BeforeItem();
            _sb.Append(v ? "true" : "false");
            return this;
        }

        public JsonWriter Null()
        {
            BeforeItem();
            _sb.Append("null");
            return this;
        }

        public JsonWriter Raw(string json)
        {
            BeforeItem();
            _sb.Append(json);
            return this;
        }

        private void AppendString(string s)
        {
            _sb.Append('"');
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                switch (c)
                {
                    case '"': _sb.Append("\\\""); break;
                    case '\\': _sb.Append("\\\\"); break;
                    case '\b': _sb.Append("\\b"); break;
                    case '\f': _sb.Append("\\f"); break;
                    case '\n': _sb.Append("\\n"); break;
                    case '\r': _sb.Append("\\r"); break;
                    case '\t': _sb.Append("\\t"); break;
                    default:
                        if (c < 0x20 || c == 0x7f)
                        {
                            _sb.Append("\\u");
                            _sb.Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        }
                        else if (char.IsSurrogate(c))
                        {
                            // 落单的代理项会让 JSON 序列化成非法 UTF-8，直接替换
                            if (char.IsHighSurrogate(c) && i + 1 < s.Length && char.IsLowSurrogate(s[i + 1]))
                            {
                                _sb.Append(c); _sb.Append(s[i + 1]); i++;
                            }
                            else { _sb.Append('\uFFFD'); }
                        }
                        else { _sb.Append(c); }
                        break;
                }
            }
            _sb.Append('"');
        }

        public override string ToString() { return _sb.ToString(); }
    }

    /// <summary>请求体解析结果：只有需要的那几种形状，够用即可。</summary>
    public static class Json
    {
        /// <summary>
        /// 解析 JSON 为 Dictionary / List / string / double / bool / null。
        /// 解析失败抛 FormatException。
        /// </summary>
        public static object Parse(string text)
        {
            if (text == null) throw new FormatException("empty body");
            int pos = 0;
            SkipWs(text, ref pos);
            object v = ParseValue(text, ref pos);
            SkipWs(text, ref pos);
            return v;
        }

        public static Dictionary<string, object> ParseObject(string text)
        {
            var d = Parse(text) as Dictionary<string, object>;
            if (d == null) throw new FormatException("expected object");
            return d;
        }

        private static void SkipWs(string s, ref int p)
        {
            while (p < s.Length)
            {
                char c = s[p];
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') p++;
                else break;
            }
        }

        private static object ParseValue(string s, ref int p)
        {
            SkipWs(s, ref p);
            if (p >= s.Length) throw new FormatException("unexpected end");
            char c = s[p];
            if (c == '{') return ParseObj(s, ref p);
            if (c == '[') return ParseArr(s, ref p);
            if (c == '"') return ParseStr(s, ref p);
            if (c == 't') { Expect(s, ref p, "true"); return true; }
            if (c == 'f') { Expect(s, ref p, "false"); return false; }
            if (c == 'n') { Expect(s, ref p, "null"); return null; }
            return ParseNum(s, ref p);
        }

        private static void Expect(string s, ref int p, string lit)
        {
            if (p + lit.Length > s.Length || string.CompareOrdinal(s, p, lit, 0, lit.Length) != 0)
                throw new FormatException("bad literal");
            p += lit.Length;
        }

        private static Dictionary<string, object> ParseObj(string s, ref int p)
        {
            var d = new Dictionary<string, object>(StringComparer.Ordinal);
            p++; // {
            SkipWs(s, ref p);
            if (p < s.Length && s[p] == '}') { p++; return d; }
            while (true)
            {
                SkipWs(s, ref p);
                if (p >= s.Length || s[p] != '"') throw new FormatException("expected key");
                string k = ParseStr(s, ref p);
                SkipWs(s, ref p);
                if (p >= s.Length || s[p] != ':') throw new FormatException("expected colon");
                p++;
                d[k] = ParseValue(s, ref p);
                SkipWs(s, ref p);
                if (p >= s.Length) throw new FormatException("unterminated object");
                if (s[p] == ',') { p++; continue; }
                if (s[p] == '}') { p++; return d; }
                throw new FormatException("expected , or }");
            }
        }

        private static List<object> ParseArr(string s, ref int p)
        {
            var a = new List<object>();
            p++; // [
            SkipWs(s, ref p);
            if (p < s.Length && s[p] == ']') { p++; return a; }
            while (true)
            {
                a.Add(ParseValue(s, ref p));
                SkipWs(s, ref p);
                if (p >= s.Length) throw new FormatException("unterminated array");
                if (s[p] == ',') { p++; continue; }
                if (s[p] == ']') { p++; return a; }
                throw new FormatException("expected , or ]");
            }
        }

        private static string ParseStr(string s, ref int p)
        {
            p++; // opening quote
            var sb = new StringBuilder();
            while (true)
            {
                if (p >= s.Length) throw new FormatException("unterminated string");
                char c = s[p++];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (p >= s.Length) throw new FormatException("bad escape");
                char e = s[p++];
                switch (e)
                {
                    case '"': sb.Append('"'); break;
                    case '\\': sb.Append('\\'); break;
                    case '/': sb.Append('/'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'u':
                        if (p + 4 > s.Length) throw new FormatException("bad \\u");
                        sb.Append((char)int.Parse(s.Substring(p, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
                        p += 4;
                        break;
                    default: throw new FormatException("bad escape char");
                }
            }
        }

        private static double ParseNum(string s, ref int p)
        {
            int start = p;
            while (p < s.Length)
            {
                char c = s[p];
                if ((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E') p++;
                else break;
            }
            if (p == start) throw new FormatException("bad number");
            return double.Parse(s.Substring(start, p - start), CultureInfo.InvariantCulture);
        }

        // ---- 便捷取值 ----

        public static string Str(Dictionary<string, object> d, string key, string def)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v is string) return (string)v;
            return def;
        }

        public static long Long(Dictionary<string, object> d, string key, long def)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v is double) return (long)(double)v;
            return def;
        }

        public static bool Bool(Dictionary<string, object> d, string key, bool def)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v is bool) return (bool)v;
            return def;
        }

        public static List<object> Arr(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v)) return v as List<object>;
            return null;
        }
    }
}
