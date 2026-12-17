// ContinuousAgent Windows 启动器（WinForms，C# 5 语法，供 .NET Framework 4.x 的 csc.exe 编译）
// 行为：隐藏窗口调用 start-windows.ps1 起服务（复用其 Node 检测 / 自动安装 / 构建逻辑），
//       实时把脚本输出打进窗口日志；可一键打开网页界面、停止本启动器起的服务。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Windows.Forms;

namespace ContinuousAgentLauncher
{
    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm());
        }
    }

    internal sealed class MainForm : Form
    {
        private const int DefaultPort = 7800;
        private const string AppTitle = "ContinuousAgent";
        private const string AppSub = "本机常驻 AI 智能体 · 图形启动器";
        private const string LauncherVersion = "1.0.0";

        private static readonly Color Bg = Color.FromArgb(11, 13, 18);
        private static readonly Color Card = Color.FromArgb(20, 25, 34);
        private static readonly Color Line = Color.FromArgb(42, 50, 65);
        private static readonly Color TextCol = Color.FromArgb(228, 233, 242);
        private static readonly Color Dim = Color.FromArgb(150, 160, 178);
        private static readonly Color Accent = Color.FromArgb(47, 128, 237);
        private static readonly Color OkCol = Color.FromArgb(56, 200, 140);
        private static readonly Color WarnCol = Color.FromArgb(240, 176, 60);

        private readonly string _root;
        private readonly string _logDir;

        private Process _svc;          // 本启动器启动的 powershell -> node 进程树
        private string _logFile;
        private bool _autoOpened;

        private Label _lblState;
        private Label _lblDetail;
        private Label _lblFoot;
        private NumericUpDown _numPort;
        private CheckBox _chkAuto;
        private TextBox _txtLog;
        private Button _btnStart;
        private Button _btnOpen;
        private Button _btnStop;
        private Button _btnFolder;
        private Timer _timer;

        private NotifyIcon _tray;       // 系统托盘图标（关闭窗口后仍驻留）
        private bool _exiting;          // true = 真正退出，关闭事件放行
        private bool _trayHintShown;    // 首次缩到托盘时给一次气泡提示

        public MainForm()
        {
            _root = ResolveRoot();
            _logDir = Path.Combine(_root, "launcher", "logs");

            Text = AppTitle + " 启动器";
            ClientSize = new Size(660, 540);
            MinimumSize = new Size(620, 500);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Bg;
            ForeColor = TextCol;
            Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular);
            DoubleBuffered = true;

            ApplyIcon();
            BuildUi();

            _timer = new Timer();
            _timer.Interval = 1200;
            _timer.Tick += delegate { RefreshStatus(); };
            _timer.Start();

            FormClosing += OnFormClosing;
            FormClosed += OnFormClosed;
            Load += delegate { InitTray(); };

            AppendLog("启动器 v" + LauncherVersion + " 已就绪");
            AppendLog("项目目录：" + _root);
            RefreshStatus();
        }

        // ---------------- 基础 ----------------

        private static string ResolveRoot()
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            List<string> dirs = new List<string>();
            dirs.Add(baseDir);
            DirectoryInfo parent = Directory.GetParent(baseDir);
            if (parent != null) dirs.Add(parent.FullName);
            dirs.Add(@"C:\Users\abstudio\Documents\ContinuousAgent");
            for (int i = 0; i < dirs.Count; i++)
            {
                if (File.Exists(Path.Combine(dirs[i], "start-windows.ps1"))) return dirs[i];
            }
            return baseDir;
        }

        private void ApplyIcon()
        {
            try
            {
                Icon ico = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (ico != null) Icon = ico;
            }
            catch
            {
                // 图标取不到不影响功能
            }
        }

        private void BuildUi()
        {
            // 顶部品牌条
            Panel head = new Panel();
            head.SetBounds(0, 0, ClientSize.Width, 74);
            head.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            head.BackColor = Color.FromArgb(16, 20, 28);
            Controls.Add(head);

            PictureBox pic = new PictureBox();
            pic.SetBounds(20, 13, 48, 48);
            pic.SizeMode = PictureBoxSizeMode.Zoom;
            try
            {
                if (Icon != null) pic.Image = new Icon(Icon, 48, 48).ToBitmap();
            }
            catch
            {
            }
            head.Controls.Add(pic);

            Label title = new Label();
            title.Text = AppTitle;
            title.Font = new Font("Microsoft YaHei UI", 15F, FontStyle.Bold);
            title.ForeColor = TextCol;
            title.AutoSize = true;
            title.Location = new Point(84, 13);
            head.Controls.Add(title);

            Label sub = new Label();
            sub.Text = AppSub;
            sub.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular);
            sub.ForeColor = Dim;
            sub.AutoSize = true;
            sub.Location = new Point(86, 44);
            head.Controls.Add(sub);

            // 状态卡片
            Panel card = new Panel();
            card.SetBounds(20, 92, 620, 96);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            card.BackColor = Card;
            card.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen p = new Pen(Line)) e.Graphics.DrawRectangle(p, 0, 0, card.Width - 1, card.Height - 1);
            };
            Controls.Add(card);

            _lblState = new Label();
            _lblState.Text = "○ 已停止";
            _lblState.Font = new Font("Microsoft YaHei UI", 12F, FontStyle.Bold);
            _lblState.ForeColor = Dim;
            _lblState.AutoSize = true;
            _lblState.Location = new Point(16, 14);
            card.Controls.Add(_lblState);

            _lblDetail = new Label();
            _lblDetail.Text = "端口 " + DefaultPort + " 未监听";
            _lblDetail.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular);
            _lblDetail.ForeColor = Dim;
            _lblDetail.AutoSize = false;
            _lblDetail.SetBounds(18, 50, 380, 38);
            card.Controls.Add(_lblDetail);

            Label portLabel = new Label();
            portLabel.Text = "端口";
            portLabel.ForeColor = Dim;
            portLabel.AutoSize = true;
            portLabel.Location = new Point(414, 18);
            card.Controls.Add(portLabel);

            _numPort = new NumericUpDown();
            _numPort.Minimum = 1024;
            _numPort.Maximum = 65535;
            _numPort.Value = DefaultPort;
            _numPort.SetBounds(456, 14, 80, 26);
            _numPort.BackColor = Color.FromArgb(14, 18, 25);
            _numPort.ForeColor = TextCol;
            _numPort.BorderStyle = BorderStyle.FixedSingle;
            _numPort.ValueChanged += delegate { _autoOpened = false; RefreshStatus(); };
            card.Controls.Add(_numPort);

            _chkAuto = new CheckBox();
            _chkAuto.Text = "启动后自动打开界面";
            _chkAuto.ForeColor = Dim;
            _chkAuto.Checked = true;
            _chkAuto.AutoSize = true;
            _chkAuto.Location = new Point(414, 52);
            card.Controls.Add(_chkAuto);

            // 日志
            Label logLabel = new Label();
            logLabel.Text = "运行日志";
            logLabel.ForeColor = Dim;
            logLabel.AutoSize = true;
            logLabel.Location = new Point(22, 200);
            Controls.Add(logLabel);

            _txtLog = new TextBox();
            _txtLog.Multiline = true;
            _txtLog.ReadOnly = true;
            _txtLog.ScrollBars = ScrollBars.Vertical;
            _txtLog.WordWrap = false;
            _txtLog.BackColor = Color.FromArgb(9, 11, 16);
            _txtLog.ForeColor = Color.FromArgb(200, 210, 225);
            _txtLog.BorderStyle = BorderStyle.FixedSingle;
            _txtLog.Font = new Font("Consolas", 9F, FontStyle.Regular);
            _txtLog.SetBounds(20, 224, 620, 214);
            _txtLog.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;
            Controls.Add(_txtLog);

            // 按钮行
            _btnStart = MakeButton("启动服务", 20, 456, 150, true);
            _btnStart.Click += delegate { StartService(); };
            Controls.Add(_btnStart);

            _btnOpen = MakeButton("打开界面", 182, 456, 150, false);
            _btnOpen.Click += delegate { OpenUi(); };
            Controls.Add(_btnOpen);

            _btnStop = MakeButton("停止服务", 344, 456, 150, false);
            _btnStop.Click += delegate { StopService(); };
            Controls.Add(_btnStop);

            _btnFolder = MakeButton("打开目录", 506, 456, 134, false);
            _btnFolder.Click += delegate { OpenFolder(); };
            Controls.Add(_btnFolder);

            foreach (Button b in new Button[] { _btnStart, _btnOpen, _btnStop, _btnFolder })
            {
                b.Anchor = AnchorStyles.Left | AnchorStyles.Bottom;
            }

            _lblFoot = new Label();
            _lblFoot.Text = "日志目录：" + _logDir;
            _lblFoot.ForeColor = Dim;
            _lblFoot.Font = new Font("Microsoft YaHei UI", 8.5F, FontStyle.Regular);
            _lblFoot.AutoSize = false;
            _lblFoot.SetBounds(22, 508, 620, 22);
            _lblFoot.Anchor = AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;
            Controls.Add(_lblFoot);
        }

        private static Button MakeButton(string text, int x, int y, int w, bool primary)
        {
            Button b = new Button();
            b.Text = text;
            b.SetBounds(x, y, w, 40);
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 1;
            b.FlatAppearance.BorderColor = primary ? Accent : Line;
            b.BackColor = primary ? Accent : Card;
            b.ForeColor = primary ? Color.White : TextCol;
            b.Font = new Font("Microsoft YaHei UI", 10F, FontStyle.Regular);
            b.Cursor = Cursors.Hand;
            b.UseVisualStyleBackColor = false;
            return b;
        }

        // ---------------- 状态 ----------------

        private static bool IsPortOpen(int port)
        {
            try
            {
                using (TcpClient c = new TcpClient())
                {
                    IAsyncResult ar = c.BeginConnect("127.0.0.1", port, null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(400)) return false;
                    c.EndConnect(ar);
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        private bool ServiceAlive()
        {
            try
            {
                return _svc != null && !_svc.HasExited;
            }
            catch
            {
                return false;
            }
        }

        private void RefreshStatus()
        {
            if (_numPort == null) return;
            int port = (int)_numPort.Value;
            bool up = IsPortOpen(port);
            bool mine = ServiceAlive();

            if (up)
            {
                _lblState.Text = mine ? "● 运行中" : "● 运行中（外部进程）";
                _lblState.ForeColor = OkCol;
                _lblDetail.Text = "http://127.0.0.1:" + port + Environment.NewLine +
                    (mine ? "由本启动器启动" : "不是本启动器启动的，停止按钮不会动它");
                _btnStart.Enabled = true;
                _btnOpen.Enabled = true;
                _btnStop.Enabled = mine;
            }
            else if (mine)
            {
                _lblState.Text = "◐ 启动中…";
                _lblState.ForeColor = WarnCol;
                _lblDetail.Text = "正在执行 start-windows.ps1（含环境检测 / 构建），详见下方日志";
                _btnStart.Enabled = false;
                _btnOpen.Enabled = false;
                _btnStop.Enabled = true;
            }
            else
            {
                _lblState.Text = "○ 已停止";
                _lblState.ForeColor = Dim;
                _lblDetail.Text = "端口 " + port + " 未监听" + Environment.NewLine + "点击「启动服务」开始";
                _btnStart.Enabled = true;
                _btnOpen.Enabled = false;
                _btnStop.Enabled = false;
            }

            if (up && mine && _chkAuto.Checked && !_autoOpened)
            {
                _autoOpened = true;
                AppendLog("服务已就绪，自动打开界面");
                OpenUi();
            }
        }

        // ---------------- 动作 ----------------

        private void StartService()
        {
            int port = (int)_numPort.Value;
            if (IsPortOpen(port))
            {
                AppendLog("端口 " + port + " 已在监听，直接打开界面（不会重复启动）");
                OpenUi();
                return;
            }
            if (ServiceAlive())
            {
                AppendLog("服务正在启动中，请稍候…");
                return;
            }

            string script = Path.Combine(_root, "start-windows.ps1");
            if (!File.Exists(script))
            {
                AppendLog("找不到启动脚本：" + script);
                MessageBox.Show(this, "找不到 start-windows.ps1：\r\n" + script, AppTitle,
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            _autoOpened = false;
            try
            {
                if (!Directory.Exists(_logDir)) Directory.CreateDirectory(_logDir);
                _logFile = Path.Combine(_logDir, "launcher-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".log");
            }
            catch
            {
                _logFile = null;
            }

            AppendLog("启动：start-windows.ps1 -NoOpen -Port " + port);

            string cmd = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; & '" + script +
                         "' -NoOpen -Port " + port;
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = "powershell.exe";
            psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command \"" + cmd + "\"";
            psi.WorkingDirectory = _root;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;

            Process p = new Process();
            p.StartInfo = psi;
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
            {
                if (e.Data != null) AppendLog(e.Data);
            };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
            {
                if (e.Data != null) AppendLog("[stderr] " + e.Data);
            };
            p.EnableRaisingEvents = true;
            p.Exited += delegate { OnServiceExited(); };

            try
            {
                p.Start();
            }
            catch (Exception ex)
            {
                AppendLog("启动失败：" + ex.Message);
                MessageBox.Show(this, "无法启动 PowerShell：\r\n" + ex.Message, AppTitle,
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            _svc = p;
            AppendLog("PowerShell 进程 PID = " + p.Id);
            RefreshStatus();
        }

        private void OnServiceExited()
        {
            string code = "?";
            try
            {
                if (_svc != null) code = _svc.ExitCode.ToString();
            }
            catch
            {
            }
            AppendLog("服务进程已退出（退出码 " + code + "）");
            RefreshStatus();
        }

        private void StopService()
        {
            if (!ServiceAlive())
            {
                AppendLog("当前没有由本启动器启动的服务进程，未做任何操作");
                RefreshStatus();
                return;
            }

            int pid = _svc.Id;
            AppendLog("停止服务：taskkill /PID " + pid + " /T /F");
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo("taskkill", "/PID " + pid + " /T /F");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                Process k = Process.Start(psi);
                string outp = k.StandardOutput.ReadToEnd() + k.StandardError.ReadToEnd();
                k.WaitForExit(10000);
                if (outp.Trim().Length > 0) AppendLog(outp.Trim());
            }
            catch (Exception ex)
            {
                AppendLog("停止失败：" + ex.Message);
            }
            RefreshStatus();
        }

        private void OpenUi()
        {
            int port = (int)_numPort.Value;
            string url = "http://127.0.0.1:" + port + "/";
            try
            {
                Process.Start(url);
                AppendLog("打开界面：" + url);
            }
            catch (Exception ex)
            {
                AppendLog("打开界面失败：" + ex.Message);
            }
        }

        private void OpenFolder()
        {
            try
            {
                Process.Start("explorer.exe", "\"" + _root + "\"");
                AppendLog("打开目录：" + _root);
            }
            catch (Exception ex)
            {
                AppendLog("打开目录失败：" + ex.Message);
            }
        }

        // ---------------- 日志 ----------------

        private void AppendLog(string line)
        {
            string text = "[" + DateTime.Now.ToString("HH:mm:ss") + "] " + line + Environment.NewLine;
            try
            {
                if (_txtLog != null && _txtLog.InvokeRequired)
                {
                    _txtLog.BeginInvoke(new Action<string>(AppendLog), new object[] { line });
                    return;
                }
            }
            catch
            {
                return;
            }

            try
            {
                if (_txtLog != null) _txtLog.AppendText(text);
            }
            catch
            {
            }

            try
            {
                if (_logFile != null)
                {
                    File.AppendAllText(_logFile, text, new UTF8Encoding(false));
                }
            }
            catch
            {
            }
        }

        // ---------------- 托盘 ----------------

        private void InitTray()
        {
            if (_tray != null) return;
            try
            {
                _tray = new NotifyIcon();
                _tray.Icon = Icon != null ? Icon : SystemIcons.Application;
                _tray.Text = AppTitle + " 启动器";
                _tray.Visible = true;

                ContextMenuStrip menu = new ContextMenuStrip();
                menu.Items.Add("显示主窗口", null, delegate { RestoreFromTray(); });
                menu.Items.Add("打开界面", null, delegate { OpenUi(); });
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("停止服务并退出", null, delegate { ExitApp(true); });
                menu.Items.Add("退出启动器（服务继续运行）", null, delegate { ExitApp(false); });
                _tray.ContextMenuStrip = menu;
                _tray.DoubleClick += delegate { RestoreFromTray(); };
            }
            catch (Exception ex)
            {
                AppendLog("创建托盘图标失败：" + ex.Message);
            }
        }

        private void HideToTray()
        {
            if (_tray == null) InitTray();
            ShowInTaskbar = false;
            Hide();
            AppendLog("窗口已最小化到系统托盘（双击托盘图标可恢复），服务继续在本机运行");
            if (_tray != null && !_trayHintShown)
            {
                _trayHintShown = true;
                try
                {
                    _tray.ShowBalloonTip(3000, AppTitle + " 启动器",
                        "已最小化到系统托盘，双击图标可恢复窗口。", ToolTipIcon.Info);
                }
                catch
                {
                    // 气泡提示失败不影响功能（部分系统禁用了通知）
                }
            }
        }

        private void RestoreFromTray()
        {
            ShowInTaskbar = true;
            Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            BringToFront();
            RefreshStatus();
            AppendLog("窗口已从系统托盘恢复");
        }

        private void ExitApp(bool stopService)
        {
            if (stopService) StopService();
            _exiting = true;
            Close();
        }

        // ---------------- 关闭 ----------------

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (_exiting) return;   // 托盘菜单已决定退出，直接放行

            if (ServiceAlive())
            {
                DialogResult r = MessageBox.Show(this,
                    "服务仍在运行，要停止它并退出吗？" + Environment.NewLine + Environment.NewLine +
                    "选「是」：停止服务并退出启动器。" + Environment.NewLine +
                    "选「否」：最小化到系统托盘，服务继续运行（双击托盘图标可恢复窗口）。",
                    AppTitle + " 启动器",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
                if (r == DialogResult.No)
                {
                    e.Cancel = true;
                    HideToTray();
                    return;
                }
                StopService();
            }

            _exiting = true;
        }

        private void OnFormClosed(object sender, FormClosedEventArgs e)
        {
            if (_timer != null)
            {
                _timer.Stop();
                _timer.Dispose();
                _timer = null;
            }
            if (_tray != null)
            {
                try
                {
                    _tray.Visible = false;
                    _tray.Dispose();
                }
                catch
                {
                }
                _tray = null;
            }
        }
    }
}
