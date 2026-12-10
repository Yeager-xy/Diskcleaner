using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

namespace DiskCleaner
{
    public sealed class HttpRequest
    {
        public string Method;
        public string Path;                             // 不含查询串
        public string RawQuery;
        public Dictionary<string, string> Query = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, string> Headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        public string Body = "";

        public string Q(string key) { string v; return Query.TryGetValue(key, out v) ? v : null; }
        public string Q(string key, string def) { string v; return Query.TryGetValue(key, out v) ? v : def; }
        public int QInt(string key, int def)
        {
            int n; return int.TryParse(Q(key), out n) ? n : def;
        }
    }

    public sealed class HttpResponse
    {
        public int Status = 200;
        public string ContentType = "application/json; charset=utf-8";
        public byte[] Body = new byte[0];
        public readonly Dictionary<string, string> Headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        public static HttpResponse Json(string s, int status)
        {
            return new HttpResponse
            {
                Status = status,
                ContentType = "application/json; charset=utf-8",
                Body = Encoding.UTF8.GetBytes(s)
            };
        }

        public static HttpResponse Json(string s) { return Json(s, 200); }

        public static HttpResponse Err(string code, string message, int status)
        {
            var w = new JsonWriter();
            w.Obj(); w.Prop("error").Obj(); w.Prop("code").Val(code); w.Prop("message").Val(message);
            w.EndObj(); w.EndObj();
            return Json(w.ToString(), status);
        }

        public static HttpResponse File(byte[] body, string contentType, string downloadName)
        {
            var r = new HttpResponse { Status = 200, ContentType = contentType, Body = body };
            if (downloadName != null)
            {
                r.Headers["Content-Disposition"] = "attachment; filename=\"" + downloadName + "\"";
            }
            return r;
        }
    }

    /// <summary>
    /// TcpListener 上的最小 HTTP/1.1。不用 HttpListener：
    /// 后者对 http://+:port/ 需要管理员注册 URL ACL，本项目要求普通权限即可运行。
    /// 只监听 127.0.0.1，不对外暴露。
    /// </summary>
    public sealed class HttpServer
    {
        private readonly TcpListener _listener;
        private readonly Func<HttpRequest, HttpResponse> _handler;
        private volatile bool _running;

        public int Port { get; private set; }
        public string Url { get { return "http://127.0.0.1:" + Port + "/"; } }

        public HttpServer(int port, Func<HttpRequest, HttpResponse> handler)
        {
            _handler = handler;
            _listener = new TcpListener(IPAddress.Loopback, port);
        }

        public void Start()
        {
            _listener.Start(64);
            Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
            _running = true;
            var t = new Thread(AcceptLoop);
            t.IsBackground = true;
            t.Name = "http-accept";
            t.Start();
        }

        public void Stop()
        {
            _running = false;
            try { _listener.Stop(); } catch { }
        }

        private void AcceptLoop()
        {
            while (_running)
            {
                TcpClient client = null;
                try { client = _listener.AcceptTcpClient(); }
                catch { if (!_running) return; continue; }

                ThreadPool.QueueUserWorkItem(delegate(object o) { Handle((TcpClient)o); }, client);
            }
        }

        private void Handle(TcpClient client)
        {
            try
            {
                client.NoDelay = true;
                client.ReceiveTimeout = 30000;
                client.SendTimeout = 60000;
                using (client)
                using (NetworkStream ns = client.GetStream())
                {
                    HttpRequest req = ReadRequest(ns);
                    if (req == null) return;

                    HttpResponse res;
                    try
                    {
                        res = _handler(req);
                    }
                    catch (Exception ex)
                    {
                        res = HttpResponse.Err("INTERNAL", ex.Message, 500);
                    }
                    if (res == null) res = HttpResponse.Err("NOT_FOUND", "no route", 404);
                    WriteResponse(ns, req, res);
                }
            }
            catch
            {
                // 单个连接失败不影响服务
            }
        }

        private static HttpRequest ReadRequest(NetworkStream ns)
        {
            // 读到 \r\n\r\n 为止解析头部
            var buf = new MemoryStream(4096);
            var one = new byte[1];
            int matched = 0;
            while (true)
            {
                int n = ns.Read(one, 0, 1);
                if (n <= 0) return null;
                buf.WriteByte(one[0]);
                if ((matched == 0 && one[0] == '\r') || (matched == 1 && one[0] == '\n')
                    || (matched == 2 && one[0] == '\r') || (matched == 3 && one[0] == '\n'))
                {
                    matched++;
                    if (matched == 4) break;
                }
                else matched = one[0] == '\r' ? 1 : 0;

                if (buf.Length > 64 * 1024) return null;
            }

            string head = Encoding.UTF8.GetString(buf.ToArray());
            string[] lines = head.Split(new string[] { "\r\n" }, StringSplitOptions.RemoveEmptyEntries);
            if (lines.Length == 0) return null;

            string[] parts = lines[0].Split(' ');
            if (parts.Length < 2) return null;

            var req = new HttpRequest();
            req.Method = parts[0].ToUpperInvariant();

            string target = parts[1];
            int qi = target.IndexOf('?');
            if (qi >= 0)
            {
                req.Path = Uri.UnescapeDataString(target.Substring(0, qi));
                req.RawQuery = target.Substring(qi + 1);
                foreach (string kv in req.RawQuery.Split('&'))
                {
                    if (kv.Length == 0) continue;
                    int eq = kv.IndexOf('=');
                    string k, v;
                    if (eq < 0) { k = kv; v = ""; }
                    else { k = kv.Substring(0, eq); v = kv.Substring(eq + 1); }
                    req.Query[Uri.UnescapeDataString(k)] = Uri.UnescapeDataString(v.Replace('+', ' '));
                }
            }
            else req.Path = Uri.UnescapeDataString(target);

            for (int i = 1; i < lines.Length; i++)
            {
                int c = lines[i].IndexOf(':');
                if (c <= 0) continue;
                req.Headers[lines[i].Substring(0, c).Trim()] = lines[i].Substring(c + 1).Trim();
            }

            string cl;
            if (req.Headers.TryGetValue("Content-Length", out cl))
            {
                int len;
                if (int.TryParse(cl, out len) && len > 0 && len < 8 * 1024 * 1024)
                {
                    byte[] body = new byte[len];
                    int got = 0;
                    while (got < len)
                    {
                        int n = ns.Read(body, got, len - got);
                        if (n <= 0) break;
                        got += n;
                    }
                    req.Body = Encoding.UTF8.GetString(body, 0, got);
                }
            }
            return req;
        }

        private static void WriteResponse(NetworkStream ns, HttpRequest req, HttpResponse res)
        {
            var sb = new StringBuilder(256);
            sb.Append("HTTP/1.1 ").Append(res.Status).Append(' ').Append(StatusText(res.Status)).Append("\r\n");
            sb.Append("Content-Type: ").Append(res.ContentType).Append("\r\n");
            sb.Append("Content-Length: ").Append(res.Body.Length).Append("\r\n");
            sb.Append("Cache-Control: no-store\r\n");
            sb.Append("X-Content-Type-Options: nosniff\r\n");
            sb.Append("Connection: close\r\n");
            foreach (var kv in res.Headers) sb.Append(kv.Key).Append(": ").Append(kv.Value).Append("\r\n");
            sb.Append("\r\n");

            byte[] headBytes = Encoding.UTF8.GetBytes(sb.ToString());
            ns.Write(headBytes, 0, headBytes.Length);
            if (res.Body.Length > 0) ns.Write(res.Body, 0, res.Body.Length);
            ns.Flush();
        }

        private static string StatusText(int code)
        {
            switch (code)
            {
                case 200: return "OK";
                case 204: return "No Content";
                case 400: return "Bad Request";
                case 403: return "Forbidden";
                case 404: return "Not Found";
                case 409: return "Conflict";
                case 422: return "Unprocessable Entity";
                case 500: return "Internal Server Error";
                default: return "Status";
            }
        }
    }
}
