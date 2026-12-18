// Real WebView2 capture and scroll-audit harness.
//
// Normal mode loads a URL in an actual Microsoft Edge WebView2 browser, waits
// for navigation plus a settle delay, captures the rendered viewport as PNG,
// and prints one JSON line.
//
// Audit mode additionally switches each right-hand Lattice tab, measures the
// full Dockview sizing chain with getComputedStyle/getBoundingClientRect,
// scrolls the module's designated scroll owner to its final child, and writes
// top/bottom PNGs plus a JSON report. This is evidence from the same engine
// NAI OS embeds, not a browser-preview-only inspection.
//
// Exit codes: 0 = captured/audited, 2 = any failure.

using System.Drawing;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace WebView2Smoke;

internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = false,
    };

    [STAThread]
    private static int Main(string[] args)
    {
        Options options;
        try
        {
            options = Options.Parse(args);
        }
        catch (ArgumentException ex)
        {
            Emit(new Dictionary<string, object?> { ["ok"] = false, ["error"] = ex.Message });
            return 2;
        }

        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        using var form = new SmokeForm(options);
        Application.Run(form);

        Emit(form.Result);
        return form.Result.TryGetValue("ok", out var ok) && ok is true ? 0 : 2;
    }

    private static void Emit(Dictionary<string, object?> result)
    {
        Console.Out.WriteLine(JsonSerializer.Serialize(result, JsonOptions));
        Console.Out.Flush();
    }
}

internal sealed partial class SmokeForm : Form
{
    private const int NavigationTimeoutMs = 30_000;
    private static readonly string[] AuditTabs =
    [
        "HEALTH & STREAM",
        "STORAGE",
        "COMPONENTS",
        "HOST & GPU",
    ];

    private static readonly string[] TickerAuditTabs =
    [
        "HEALTH & STREAM",
        "STORAGE",
        "COMPONENTS",
        "REQUEST → RESPONSE TRACES",
        "EXECUTION CHAIN",
        "ERROR INTELLIGENCE",
        "HOST & GPU",
    ];

    private static readonly string[] TickerRequiredTabs =
    [
        "HEALTH & STREAM",
        "STORAGE",
        "COMPONENTS",
        "REQUEST → RESPONSE TRACES",
        "EXECUTION CHAIN",
    ];

    private readonly Options _options;
    private readonly WebView2 _webView;
    private readonly List<CoreWebView2Frame> _auditFrames = new();
    private readonly List<(string Source, string Json)> _webMessages = new();

    public Dictionary<string, object?> Result { get; private set; } = new()
    {
        ["ok"] = false,
        ["error"] = "harness did not run",
    };

    public SmokeForm(Options options)
    {
        _options = options;
        Text = "NAI Lattice WebView2 audit";
        ClientSize = new Size(options.Width, options.Height);
        StartPosition = FormStartPosition.Manual;
        Location = new Point(0, 0);
        ShowInTaskbar = false;

        _webView = new WebView2 { Dock = DockStyle.Fill };
        Controls.Add(_webView);
        Shown += OnShown;
    }

    protected override bool ShowWithoutActivation => true;

    private async void OnShown(object? sender, EventArgs e)
    {
        var outputPng = Path.GetFullPath(_options.OutPath);
        var outDir = _options.OutDir is null
            ? (Path.GetDirectoryName(outputPng) ?? Directory.GetCurrentDirectory())
            : Path.GetFullPath(_options.OutDir);
        try
        {
            Directory.CreateDirectory(outDir);
            var userDataFolder = _options.UserDataDir
                ?? Path.Combine(Path.GetTempPath(), "nai-webview2-audit");
            Directory.CreateDirectory(userDataFolder);

            var environment = await CoreWebView2Environment.CreateAsync(null, userDataFolder);
            await _webView.EnsureCoreWebView2Async(environment);
            var core = _webView.CoreWebView2 ?? throw new InvalidOperationException("CoreWebView2 was not created");
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            if (_options.AuditDock || _options.AuditDockCompound || _options.AuditPreviewSecurity)
            {
                if (_options.AuditDock || _options.AuditDockCompound)
                {
                    await core.AddScriptToExecuteOnDocumentCreatedAsync(ReadEmbeddedDockAudit());
                }
                void RegisterFrame(CoreWebView2Frame frame)
                {
                    _auditFrames.Add(frame);
                    // Record frame-level bridge delivery separately from the
                    // top-level CoreWebView2.WebMessageReceived event.
                    frame.WebMessageReceived += (_, messageArgs) =>
                    {
                        try
                        {
                            _webMessages.Add((
                                $"frame:{frame.FrameId}:{messageArgs.Source ?? string.Empty}",
                                messageArgs.WebMessageAsJson ?? string.Empty));
                        }
                        catch (Exception)
                        {
                            // A malformed frame message must not break the audit.
                        }
                    };
                    // The display-only preview nests the remote application one
                    // frame deeper than an approved app. CoreWebView2Frame has
                    // its own FrameCreated event in this SDK.
                    frame.FrameCreated += (_, childArgs) => RegisterFrame(childArgs.Frame);
                }
                core.FrameCreated += (_, frameArgs) => RegisterFrame(frameArgs.Frame);
            }

            if (_options.InjectTauriIpcBridge)
            {
                // Reproduce the NAI OS Tauri shell's injected bridge. This is
                // deliberately the same wrapper string found in the installed
                // NAI-OS.exe; it is test-only and records messages without
                // invoking any privileged command.
                await core.AddScriptToExecuteOnDocumentCreatedAsync(
                    "Object.defineProperty(window, 'ipc', { value: Object.freeze({ postMessage: (s) => window.chrome.webview.postMessage(s) }) });");
                core.WebMessageReceived += (_, messageArgs) =>
                {
                    try
                    {
                        _webMessages.Add((messageArgs.Source ?? string.Empty, messageArgs.WebMessageAsJson ?? string.Empty));
                    }
                    catch (Exception)
                    {
                        // A malformed message must not break the audit.
                    }
                };
            }

            var navigated = new TaskCompletionSource<CoreWebView2NavigationCompletedEventArgs>(
                TaskCreationOptions.RunContinuationsAsynchronously);
            void OnNavigationCompleted(object? _, CoreWebView2NavigationCompletedEventArgs completed)
                => navigated.TrySetResult(completed);

            core.NavigationCompleted += OnNavigationCompleted;
            try
            {
                core.Navigate(_options.Url);
                var first = await Task.WhenAny(navigated.Task, Task.Delay(NavigationTimeoutMs));
                if (first != navigated.Task)
                {
                    throw new TimeoutException($"navigation did not complete within {NavigationTimeoutMs} ms");
                }
                var completion = await navigated.Task;
                if (!completion.IsSuccess)
                {
                    throw new InvalidOperationException($"navigation failed: {completion.WebErrorStatus}");
                }

                if (_options.WaitMs > 0)
                {
                    await Task.Delay(_options.WaitMs);
                }

                var title = core.DocumentTitle ?? string.Empty;
                var initial = await CapturePngAsync(core, outputPng);
                var result = new Dictionary<string, object?>
                {
                    ["ok"] = true,
                    ["audit"] = null,
                    ["title"] = title,
                    ["png"] = initial["png"],
                    ["pixels"] = initial["pixels"],
                    ["dpi"] = initial["dpi"],
                    ["url"] = _options.Url,
                    ["bytes"] = initial["bytes"],
                };

                if (_options.AuditScroll)
                {
                    var rows = new List<object>();
                    foreach (var label in AuditTabs)
                    {
                        var click = await EvalAsync(core, ClickTabScript(label));
                        await Task.Delay(450);
                        var top = await EvalAsync(core, MeasureScript(label));
                        var topPng = Path.Combine(outDir, $"scroll-{Slug(label)}-top.png");
                        var topCapture = await CapturePngAsync(core, topPng);
                        var scroll = await EvalAsync(core, ScrollToBottomScript(label));
                        await Task.Delay(450);
                        var bottom = await EvalAsync(core, MeasureScript(label));
                        var bottomPng = Path.Combine(outDir, $"scroll-{Slug(label)}-bottom.png");
                        var bottomCapture = await CapturePngAsync(core, bottomPng);
                        rows.Add(new Dictionary<string, object?>
                        {
                            ["label"] = label,
                            ["click"] = click,
                            ["top"] = top,
                            ["scroll"] = scroll,
                            ["bottom"] = bottom,
                            ["topPng"] = topCapture,
                            ["bottomPng"] = bottomCapture,
                        });
                    }

                    var auditPath = Path.Combine(outDir, "scroll-audit.json");
                    await File.WriteAllTextAsync(
                        auditPath,
                        JsonSerializer.Serialize(rows, new JsonSerializerOptions { WriteIndented = true }));
                    result["audit"] = rows;
                    result["auditJson"] = auditPath;
                }

                if (_options.AuditTicker)
                {
                    var tickerAudit = await AuditTickersAsync(core, outDir);
                    result["tickerAudit"] = tickerAudit.Rows;
                    result["tickerPause"] = tickerAudit.Pause;
                    result["tickerAccessibility"] = tickerAudit.Accessibility;
                    result["tickerResize"] = tickerAudit.Resize;
                    result["tickerLive"] = tickerAudit.Live;
                    result["tickerReduced"] = tickerAudit.Reduced;
                    result["tickerAuditJson"] = tickerAudit.JsonPath;
                    result["tickerAuditOk"] = tickerAudit.Ok;
                    if (!tickerAudit.Ok)
                    {
                        result["ok"] = false;
                        result["error"] = "ticker audit: " + string.Join("; ", tickerAudit.Failures);
                    }
                }

                if (_options.AuditDiscover)
                {
                    var discover = await AuditDiscoverAccessibilityAsync(core, outDir);
                    result["discoverAccessibility"] = discover;
                    result["discoverAccessibilityOk"] = DictBool(discover, "ok");
                    if (!DictBool(discover, "ok"))
                    {
                        result["ok"] = false;
                        result["error"] = "discover accessibility: truncated value is not fully reachable";
                    }
                }

                if (_options.AuditDock || _options.AuditDockCompound)
                {
                    var dockAudit = await AuditDockAsync(core, outDir);
                    result["dockAudit"] = dockAudit;
                    result["dockAuditJson"] = dockAudit["json"];
                    result["dockEnvironment"] = dockAudit.TryGetValue("environment", out var dockEnvironment) ? dockEnvironment : null;
                    result["dockMode"] = dockAudit.TryGetValue("mode", out var dockMode) ? dockMode : null;
                    result["dockOk"] = dockAudit.TryGetValue("ok", out var dockOk) ? dockOk : false;
                    if (!DictBool(dockAudit, "ok"))
                    {
                        result["ok"] = false;
                        var failureList =
                            dockAudit.TryGetValue("failures", out var rawFailures) && rawFailures is IEnumerable<string> failures
                                ? failures
                                : Array.Empty<string>();
                        result["error"] = "dock audit: " + string.Join("; ", failureList);
                    }
                }

                if (_options.AuditPreviewSecurity)
                {
                    var previewSecurity = await AuditPreviewSecurityAsync(core, outDir);
                    result["previewSecurity"] = previewSecurity;
                    result["previewSecurityJson"] =
                        previewSecurity.TryGetValue("json", out var previewJson) ? previewJson : null;
                    result["previewSecurityOk"] =
                        previewSecurity.TryGetValue("ok", out var previewOk) ? previewOk : false;
                    if (!DictBool(previewSecurity, "ok"))
                    {
                        result["ok"] = false;
                        result["error"] = "preview security: " +
                            (previewSecurity.TryGetValue("error", out var previewError)
                                ? previewError
                                : "one or more isolation checks failed");
                    }
                }

                if (_options.AuditContrast)
                {
                    var contrast = await EvalAsync(core, ContrastAudit.Script);
                    var contrastPath = Path.Combine(outDir, "contrast-audit.json");
                    await File.WriteAllTextAsync(
                        contrastPath,
                        JsonSerializer.Serialize(contrast, new JsonSerializerOptions { WriteIndented = true }));
                    result["contrast"] = contrast;
                    result["contrastJson"] = contrastPath;
                }

                if (!string.IsNullOrWhiteSpace(_options.SearchQuery))
                {
                    var searchSubmit = await EvalAsync(core, SearchSubmitScript(_options.SearchQuery));
                    await Task.Delay(6_000);
                    var searchState = await EvalAsync(core, SearchStateScript);
                    var searchPng = Path.Combine(outDir, "search-result.png");
                    var searchCapture = await CapturePngAsync(core, searchPng);
                    result["searchSubmit"] = searchSubmit;
                    result["searchState"] = searchState;
                    result["searchPng"] = searchCapture;
                }

                Result = result;
            }
            finally
            {
                core.NavigationCompleted -= OnNavigationCompleted;
            }
        }
        catch (Exception ex)
        {
            Result = new Dictionary<string, object?>
            {
                ["ok"] = false,
                ["title"] = _webView.CoreWebView2?.DocumentTitle,
                ["png"] = outputPng,
                ["error"] = $"{ex.GetType().Name}: {ex.Message}",
            };
        }
        finally
        {
            Close();
        }
    }

    private sealed record TickerAuditResult(
        List<object> Rows,
        Dictionary<string, object?> Pause,
        Dictionary<string, object?> Accessibility,
        Dictionary<string, object?> Resize,
        Dictionary<string, object?> Live,
        Dictionary<string, object?> Reduced,
        string JsonPath,
        bool Ok,
        List<string> Failures);

    private sealed record TickerSampleStats(
        int Entries,
        int Overflowing,
        int Eligible,
        double Movement,
        bool FittingStationary,
        bool HiddenSuspended,
        int Registered,
        int DomEntries)
    {
        public Dictionary<string, object?> ToObject() => new()
        {
            ["entries"] = Entries,
            ["overflowing"] = Overflowing,
            ["eligible"] = Eligible,
            ["movementPx"] = Math.Round(Movement, 2),
            ["fittingStationary"] = FittingStationary,
            ["hiddenSuspended"] = HiddenSuspended,
            ["registered"] = Registered,
            ["domEntries"] = DomEntries,
        };
    }

    private async Task<TickerAuditResult> AuditTickersAsync(CoreWebView2 core, string outDir)
    {
        var rows = new List<object>();
        var failures = new List<string>();
        var results = new Dictionary<string, TickerSampleStats>(StringComparer.OrdinalIgnoreCase);
        // A concurrent module-catalog drawer may be open on first load. It is a
        // user-level overlay, not part of ticker acceptance; close it so the
        // dashboard fields are visible in the evidence screenshots.
        var catalog = await EvalAsync(core, CloseModuleCatalogScript());
        await Task.Delay(300);

        foreach (var label in TickerAuditTabs)
        {
            await EvalAsync(core, CloseModuleCatalogScript());
            var click = await ClickTabTrustedAsync(core, label);
            var scroll = await EvalAsync(core, ScrollPanelScript(label));
            Dictionary<string, object?>? rest = null;
            if (label == "STORAGE")
            {
                // Capture the path reading-pause label (root + meaningful tail)
                // before scrolling starts.
                await Task.Delay(350);
                rest = await CapturePngAsync(
                    core,
                    Path.Combine(outDir, "ticker-storage-rest.png"));
            }
            // Settle past the default 2 s reading pause for fields mounted now.
            await Task.Delay(2_500);
            var first = await EvalAsync(core, TickerSampleScript(label));
            var firstPng = await CapturePngAsync(core, Path.Combine(outDir, $"ticker-{Slug(label)}-a.png"));
            await Task.Delay(1_400);
            var second = await EvalAsync(core, TickerSampleScript(label));
            await Task.Delay(1_400);
            var third = await EvalAsync(core, TickerSampleScript(label));
            var secondPng = await CapturePngAsync(core, Path.Combine(outDir, $"ticker-{Slug(label)}-b.png"));
            Dictionary<string, object?>? tail = null;
            Dictionary<string, object?>? hover = null;
            if (label == "STORAGE")
            {
                // Wait for the natural end hold where the final path components
                // are aligned at the right edge (up to one full cycle).
                JsonElement? tailSample = null;
                var pathTail = false;
                var tailWaitMs = 0;
                for (var waited = 0; waited < 20_000; waited += 500)
                {
                    var sample = await EvalAsync(core, TickerSampleScript(label));
                    var entries = ReadTickerEntries(sample);
                    pathTail = entries.Any((entry) =>
                        GetString(entry, "kind") == "path"
                        && GetBool(entry, "overflow")
                        && (GetString(entry, "state") == "end-hold"
                            || Math.Abs(
                                GetDouble(entry, "x")
                                - (GetDouble(entry, "contentWidth") - GetDouble(entry, "viewportWidth"))) < 1.5));
                    if (pathTail)
                    {
                        tailSample = sample;
                        tailWaitMs = waited;
                        break;
                    }
                    await Task.Delay(500);
                }
                var tailPng = await CapturePngAsync(
                    core,
                    Path.Combine(outDir, "ticker-storage-tail.png"));
                tail = new Dictionary<string, object?>
                {
                    ["sample"] = tailSample,
                    ["waitMs"] = tailWaitMs,
                    ["png"] = tailPng,
                };
                if (!pathTail)
                {
                    failures.Add("STORAGE: path tickers did not reach their final characters");
                }
                hover = await CaptureHoverEvidenceAsync(core, outDir, label);
                if (NestedBool(hover, "copy", "ok") == false)
                {
                    failures.Add("STORAGE: COPY did not place the exact original value on the clipboard");
                }
            }
            var statsA = AnalyzeTickerSamples(first, second);
            var statsB = AnalyzeTickerSamples(second, third);
            var stats = statsA with { Movement = Math.Max(statsA.Movement, statsB.Movement) };
            results[label] = stats;
            rows.Add(new Dictionary<string, object?>
            {
                ["label"] = label,
                ["click"] = click,
                ["scroll"] = scroll,
                ["first"] = first,
                ["second"] = second,
                ["third"] = third,
                ["stats"] = stats.ToObject(),
                ["firstPng"] = firstPng,
                ["secondPng"] = secondPng,
                ["rest"] = rest,
                ["tail"] = tail,
                ["hover"] = hover,
            });
        }

        foreach (var label in TickerRequiredTabs)
        {
            if (!results.TryGetValue(label, out var stats))
            {
                failures.Add($"{label}: not measured");
                continue;
            }
            if (stats.Overflowing < 1) failures.Add($"{label}: no overflowing field");
            if (stats.Movement < 0.5)
            {
                failures.Add($"{label}: no moving field (movement {stats.Movement:0.##} px)");
            }
        }
        foreach (var (label, stats) in results)
        {
            if (!stats.FittingStationary) failures.Add($"{label}: fitting text is animated");
            if (!stats.HiddenSuspended) failures.Add($"{label}: hidden module ticker still animating");
        }

        // Global pause control, exercised through the visible header UI.
        await ClickTabTrustedAsync(core, "COMPONENTS");
        await EvalAsync(core, ScrollPanelScript("COMPONENTS"));
        await Task.Delay(1_200);
        var before1 = await EvalAsync(core, TickerSampleScript("COMPONENTS"));
        await Task.Delay(1_200);
        var before2 = await EvalAsync(core, TickerSampleScript("COMPONENTS"));
        var movementBefore = AnalyzeTickerSamples(before1, before2).Movement;

        var open = await EvalAsync(core, OpenTickerSettingsScript());
        await Task.Delay(400);
        var pauseClick = await EvalAsync(core, ClickTickerActionScript("PAUSE ALL"));
        await Task.Delay(400);
        var settingsPng = await CapturePngAsync(
            core,
            Path.Combine(outDir, "ticker-settings-paused.png"));
        var pausedSnapshot = await EvalAsync(core, TickerSnapshotScript());
        var paused1 = await EvalAsync(core, TickerSampleScript("COMPONENTS"));
        await Task.Delay(1_200);
        var paused2 = await EvalAsync(core, TickerSampleScript("COMPONENTS"));
        var pausedMovement = AnalyzeTickerSamples(paused1, paused2).Movement;

        var resumeClick = await EvalAsync(core, ClickTickerActionScript("RESUME ALL"));
        await Task.Delay(500);
        var resumedSnapshot = await EvalAsync(core, TickerSnapshotScript());
        var resumed1 = await EvalAsync(core, TickerSampleScript("COMPONENTS"));
        await Task.Delay(1_200);
        var resumed2 = await EvalAsync(core, TickerSampleScript("COMPONENTS"));
        await Task.Delay(1_200);
        var resumed3 = await EvalAsync(core, TickerSampleScript("COMPONENTS"));
        var resumedMovement = Math.Max(
            AnalyzeTickerSamples(resumed1, resumed2).Movement,
            AnalyzeTickerSamples(resumed2, resumed3).Movement);
        await EvalAsync(core, CloseTickerSettingsScript());

        var pausedFlag = GetBool(pausedSnapshot, "paused");
        var resumedFlag = GetBool(resumedSnapshot, "paused") == false;
        var pauseOk = pausedFlag && resumedFlag && pausedMovement < 0.2 && resumedMovement > 0.5;
        if (!pauseOk)
        {
            failures.Add(
                $"global pause/resume failed (paused={pausedFlag}, pausedMovement={pausedMovement:0.##}, resumedMovement={resumedMovement:0.##})");
        }

        var pause = new Dictionary<string, object?>
        {
            ["catalogClosed"] = catalog,
            ["openUi"] = open,
            ["pauseClick"] = pauseClick,
            ["settingsPng"] = settingsPng,
            ["pausedSnapshot"] = pausedSnapshot,
            ["pausedMovementPx"] = Math.Round(pausedMovement, 2),
            ["resumeClick"] = resumeClick,
            ["resumedSnapshot"] = resumedSnapshot,
            ["movementBeforePausePx"] = Math.Round(movementBefore, 2),
            ["movementAfterResumePx"] = Math.Round(resumedMovement, 2),
            ["ok"] = pauseOk,
        };

        var accessibility = await AuditLogTailAccessibilityAsync(core);
        if (!DictBool(accessibility, "ok"))
        {
            failures.Add("LOG TAIL: truncated value is not fully reachable without a ticker");
        }
        var resize = await AuditStorageResizeAsync(core, outDir);
        if (!DictBool(resize, "ok"))
        {
            failures.Add("STORAGE: overflow did not recalculate after a Dockview resize");
        }
        var live = await AuditLiveContinuityAsync(core);
        if (!DictBool(live, "ok"))
        {
            failures.Add("LIVE: a telemetry refresh restarted the ticker phase");
        }
        var reduced = await AuditReducedMotionAsync(core);
        if (!DictBool(reduced, "ok"))
        {
            failures.Add("REDUCED MOTION: tickers kept moving or the engine did not report the preference");
        }

        var jsonPath = Path.Combine(outDir, "ticker-audit.json");
        await File.WriteAllTextAsync(
            jsonPath,
            JsonSerializer.Serialize(
                new Dictionary<string, object?>
                {
                    ["rows"] = rows,
                    ["pause"] = pause,
                    ["accessibility"] = accessibility,
                    ["resize"] = resize,
                    ["live"] = live,
                    ["reduced"] = reduced,
                },
                new JsonSerializerOptions { WriteIndented = true }));
        return new TickerAuditResult(
            rows,
            pause,
            accessibility,
            resize,
            live,
            reduced,
            jsonPath,
            failures.Count == 0,
            failures);
    }

    private async Task<Dictionary<string, object?>> AuditLogTailKeyboardAsync(CoreWebView2 core)
    {
        await EvalAsync(core, "document.querySelector('.record-inspector [data-inspector-close]')?.click();");
        await EvalAsync(core, "document.querySelector('.log-scroller')?.focus(); true");
        await Task.Delay(200);
        await PressKeyAsync(core, "ArrowDown", 40);
        await PressKeyAsync(core, "Enter", 13);
        await Task.Delay(350);
        var opened = await EvalAsync(core, "!!document.querySelector('.record-inspector')");
        var expected = await EvalAsync(
            core,
            "document.querySelector('.record-inspector pre.raw--message')?.textContent || ''");
        await PressKeyAsync(core, "Tab", 9);
        var focusedKind = await EvalAsync(
            core,
            "document.activeElement?.getAttribute('data-copy-kind') || ''");
        var clipboard = string.Empty;
        var buttonText = string.Empty;
        var copyError = string.Empty;
        try
        {
            System.Windows.Forms.Clipboard.Clear();
            await PressKeyAsync(core, "Enter", 13);
            await Task.Delay(450);
            clipboard = System.Windows.Forms.Clipboard.GetText();
            buttonText = JsonString(await EvalAsync(core, "document.activeElement?.textContent?.trim() || ''"));
        }
        catch (Exception ex)
        {
            copyError = $"{ex.GetType().Name}: {ex.Message}";
        }
        await PressKeyAsync(core, "Escape", 27);
        var expectedText = JsonString(expected);
        var ok = JsonTrue(opened)
            && JsonString(focusedKind) == "message"
            && expectedText.Length > 0
            && clipboard == expectedText;
        return new Dictionary<string, object?>
        {
            ["ok"] = ok,
            ["inspectorOpened"] = JsonTrue(opened),
            ["copyFocused"] = JsonString(focusedKind),
            ["expected"] = expectedText,
            ["clipboard"] = clipboard,
            ["buttonTextAfter"] = buttonText,
            ["error"] = copyError,
        };
    }

    private async Task<Dictionary<string, object?>> AuditDiscoverKeyboardAsync(CoreWebView2 core)
    {
        await EvalAsync(core, "document.querySelector('.record-inspector [data-inspector-close]')?.click();");
        await EvalAsync(core, "document.querySelector('.result-scroller')?.focus(); true");
        await Task.Delay(200);
        await PressKeyAsync(core, "ArrowDown", 40);
        await PressKeyAsync(core, "Enter", 13);
        await Task.Delay(350);
        var opened = await EvalAsync(core, "!!document.querySelector('.record-inspector')");
        var expected = await EvalAsync(
            core,
            "document.querySelector('.record-inspector pre.raw--message')?.textContent || ''");
        await PressKeyAsync(core, "Tab", 9);
        var focusedKind = await EvalAsync(
            core,
            "document.activeElement?.getAttribute('data-copy-kind') || ''");
        var clipboard = string.Empty;
        var buttonText = string.Empty;
        var copyError = string.Empty;
        try
        {
            System.Windows.Forms.Clipboard.Clear();
            await PressKeyAsync(core, "Enter", 13);
            await Task.Delay(450);
            clipboard = System.Windows.Forms.Clipboard.GetText();
            buttonText = JsonString(await EvalAsync(core, "document.activeElement?.textContent?.trim() || ''"));
        }
        catch (Exception ex)
        {
            copyError = $"{ex.GetType().Name}: {ex.Message}";
        }
        await PressKeyAsync(core, "Escape", 27);
        var expectedText = JsonString(expected);
        var ok = JsonTrue(opened)
            && JsonString(focusedKind) == "message"
            && expectedText.Length > 0
            && clipboard == expectedText;
        return new Dictionary<string, object?>
        {
            ["ok"] = ok,
            ["inspectorOpened"] = JsonTrue(opened),
            ["copyFocused"] = JsonString(focusedKind),
            ["expected"] = expectedText,
            ["clipboard"] = clipboard,
            ["buttonTextAfter"] = buttonText,
            ["error"] = copyError,
        };
    }

    private static async Task PressKeyAsync(CoreWebView2 core, string key, int virtualKey)
    {
        var down = JsonSerializer.Serialize(new Dictionary<string, object?>
        {
            ["type"] = "keyDown",
            ["key"] = key,
            ["code"] = key,
            ["windowsVirtualKeyCode"] = virtualKey,
            ["nativeVirtualKeyCode"] = virtualKey,
        });
        var up = JsonSerializer.Serialize(new Dictionary<string, object?>
        {
            ["type"] = "keyUp",
            ["key"] = key,
            ["code"] = key,
            ["windowsVirtualKeyCode"] = virtualKey,
            ["nativeVirtualKeyCode"] = virtualKey,
        });
        await core.CallDevToolsProtocolMethodAsync("Input.dispatchKeyEvent", down);
        await core.CallDevToolsProtocolMethodAsync("Input.dispatchKeyEvent", up);
        await Task.Delay(120);
    }

    private static bool JsonTrue(JsonElement? element)
    {
        return element is { ValueKind: JsonValueKind.True };
    }

    private static string JsonString(JsonElement? element)
    {
        return element is { ValueKind: JsonValueKind.String } value
            ? value.GetString() ?? string.Empty
            : string.Empty;
    }

    private async Task<Dictionary<string, object?>> AuditLogTailAccessibilityAsync(CoreWebView2 core)
    {
        await ClickTabTrustedAsync(core, "LOG TAIL");
        await Task.Delay(700);
        await EvalAsync(core, "document.querySelector('.record-inspector [data-inspector-close]')?.click();");
        var before = await EvalAsync(core, @"(function(){
  const panel = document.querySelector('.log-tail');
  if (!panel) return { found: false };
  const rows = Array.from(panel.querySelectorAll('.log-row'));
  let best = null;
  for (const row of rows) {
    const cell = row.querySelector('.cell--message');
    if (!cell) continue;
    const message = cell.textContent || '';
    if (!best || message.length > best.message.length) {
      best = { row, message, title: cell.getAttribute('title') || '' };
    }
  }
  const tickerCount = panel.querySelectorAll('[data-ticker-kind]').length;
  if (!best) return { found: true, rows: rows.length, message: '', title: '', tickerCount };
  best.row.click();
  return { found: true, rows: rows.length, message: best.message, title: best.title, tickerCount };
})()");
        await Task.Delay(400);
        var after = await EvalAsync(core, @"(function(){
  const el = document.querySelector('.record-inspector pre.raw--message');
  return { open: !!el, text: el ? el.textContent : '' };
})()");
        await EvalAsync(core, "document.querySelector('.record-inspector [data-inspector-close]')?.click();");
        var keyboard = await AuditLogTailKeyboardAsync(core);
        var message = GetString(before, "message");
        var ok = GetBool(before, "found")
            && message.Length > 0
            && GetString(before, "title") == message
            && GetInt(before, "tickerCount") == 0
            && GetString(after, "text") == message
            && DictBool(keyboard, "ok");
        return new Dictionary<string, object?>
        {
            ["ok"] = ok,
            ["rows"] = GetInt(before, "rows"),
            ["message"] = message,
            ["title"] = GetString(before, "title"),
            ["tickerCount"] = GetInt(before, "tickerCount"),
            ["inspectorText"] = GetString(after, "text"),
            ["keyboard"] = keyboard,
        };
    }

    private async Task<Dictionary<string, object?>> AuditStorageResizeAsync(
        CoreWebView2 core,
        string outDir)
    {
        await ClickTabTrustedAsync(core, "STORAGE");
        await EvalAsync(core, ScrollPanelScript("STORAGE"));
        await Task.Delay(1_200);
        var before = await EvalAsync(core, TickerSampleScript("STORAGE"));
        var beforeGeometry = PathGeometry(before);

        var overridePayload = JsonSerializer.Serialize(new Dictionary<string, object?>
        {
            ["width"] = 1280,
            ["height"] = 1400,
            ["deviceScaleFactor"] = 1,
            ["mobile"] = false,
        });
        await core.CallDevToolsProtocolMethodAsync(
            "Emulation.setDeviceMetricsOverride",
            overridePayload);
        await Task.Delay(1_000);
        var after = await EvalAsync(core, TickerSampleScript("STORAGE"));
        var afterGeometry = PathGeometry(after);
        var narrowPng = await CapturePngAsync(
            core,
            Path.Combine(outDir, "ticker-storage-narrow.png"));

        await core.CallDevToolsProtocolMethodAsync(
            "Emulation.clearDeviceMetricsOverride",
            "{}");
        await Task.Delay(1_000);
        var restored = await EvalAsync(core, TickerSampleScript("STORAGE"));
        var restoredGeometry = PathGeometry(restored);

        var changed = beforeGeometry.count > 0
            && afterGeometry.count > 0
            && (Math.Abs(afterGeometry.viewport - beforeGeometry.viewport) > 2
                || Math.Abs(afterGeometry.overflow - beforeGeometry.overflow) > 2);
        var restoredOk = restoredGeometry.count > 0
            && Math.Abs(restoredGeometry.viewport - beforeGeometry.viewport) <= 3
            && Math.Abs(restoredGeometry.overflow - beforeGeometry.overflow) <= 3;
        return new Dictionary<string, object?>
        {
            ["ok"] = changed && restoredOk,
            ["before"] = new Dictionary<string, object?>
            {
                ["viewportWidth"] = Math.Round(beforeGeometry.viewport, 2),
                ["overflowPx"] = Math.Round(beforeGeometry.overflow, 2),
                ["fields"] = beforeGeometry.count,
            },
            ["after"] = new Dictionary<string, object?>
            {
                ["viewportWidth"] = Math.Round(afterGeometry.viewport, 2),
                ["overflowPx"] = Math.Round(afterGeometry.overflow, 2),
                ["fields"] = afterGeometry.count,
            },
            ["restored"] = new Dictionary<string, object?>
            {
                ["viewportWidth"] = Math.Round(restoredGeometry.viewport, 2),
                ["overflowPx"] = Math.Round(restoredGeometry.overflow, 2),
                ["fields"] = restoredGeometry.count,
            },
            ["narrowPng"] = narrowPng,
        };
    }

    private async Task<Dictionary<string, object?>> AuditLiveContinuityAsync(CoreWebView2 core)
    {
        await ClickTabTrustedAsync(core, "HEALTH & STREAM");
        await EvalAsync(core, ScrollPanelScript("HEALTH & STREAM"));
        await Task.Delay(2_600);

        JsonElement? first = null;
        var index = -1;
        var x0 = 0d;
        var distance = 0d;
        for (var attempt = 0; attempt < 20; attempt += 1)
        {
            first = await EvalAsync(core, TickerSampleScript("HEALTH & STREAM"));
            var entries = ReadTickerEntries(first);
            for (var candidate = 0; candidate < entries.Count; candidate += 1)
            {
                var entry = entries[candidate];
                if (GetString(entry, "kind") != "feature" || !GetBool(entry, "overflow")) continue;
                if (!GetBool(entry, "visible") || GetString(entry, "state") != "scrolling") continue;
                var entryDistance = GetDouble(entry, "contentWidth") - GetDouble(entry, "viewportWidth");
                var entryX = GetDouble(entry, "x");
                if (entryDistance < 400 || entryX < 10 || entryX > entryDistance - 240) continue;
                index = candidate;
                x0 = entryX;
                distance = entryDistance;
                break;
            }
            if (index >= 0) break;
            await Task.Delay(1_000);
        }
        if (index < 0 || first is null)
        {
            return new Dictionary<string, object?>
            {
                ["ok"] = false,
                ["reason"] = "no long feature ticker in a measurable scrolling window",
            };
        }

        await Task.Delay(6_000); // spans at least one live summary refresh
        var second = await EvalAsync(core, TickerSampleScript("HEALTH & STREAM"));
        var entriesAfter = ReadTickerEntries(second);
        if (index >= entriesAfter.Count)
        {
            return new Dictionary<string, object?> { ["ok"] = false, ["reason"] = "ticker disappeared" };
        }
        var after = entriesAfter[index];
        var x1 = GetDouble(after, "x");
        var stateAfter = GetString(after, "state");
        var ok = stateAfter != "waiting" && x1 >= x0 - 1 && x1 > x0 + 1;
        return new Dictionary<string, object?>
        {
            ["ok"] = ok,
            ["distancePx"] = Math.Round(distance, 2),
            ["xBefore"] = Math.Round(x0, 2),
            ["xAfter"] = Math.Round(x1, 2),
            ["stateAfter"] = stateAfter,
            ["waitedMs"] = 6_000,
        };
    }

    private async Task<Dictionary<string, object?>> AuditDiscoverAccessibilityAsync(
        CoreWebView2 core,
        string outDir)
    {
        await ClickTabTrustedAsync(core, "DISCOVER");
        await Task.Delay(2_000);
        await EvalAsync(core, "document.querySelector('.record-inspector [data-inspector-close]')?.click();");
        JsonElement? before = null;
        for (var attempt = 0; attempt < 10; attempt += 1)
        {
            before = await EvalAsync(core, @"(function(){
  const panel = document.querySelector('.discover-panel');
  if (!panel) return { found: false };
  const rows = Array.from(panel.querySelectorAll('.result-row'));
  let best = null;
  for (const row of rows) {
    const cell = row.querySelector('.cell.message');
    if (!cell) continue;
    const message = cell.textContent || '';
    if (!best || message.length > best.message.length) {
      best = { row, message, title: cell.getAttribute('title') || '' };
    }
  }
  const tickerCount = panel.querySelectorAll('[data-ticker-kind]').length;
  if (!best) return { found: true, rows: rows.length, message: '', title: '', tickerCount };
  best.row.click();
  return { found: true, rows: rows.length, message: best.message, title: best.title, tickerCount };
})()");
            if (GetInt(before, "rows") > 0) break;
            await Task.Delay(500);
        }
        await Task.Delay(400);
        var after = await EvalAsync(core, @"(function(){
  const el = document.querySelector('.record-inspector pre.raw--message');
  return { open: !!el, text: el ? el.textContent : '' };
})()");
        var png = await CapturePngAsync(
            core,
            Path.Combine(outDir, "discover-accessibility.png"));
        await EvalAsync(core, "document.querySelector('.record-inspector [data-inspector-close]')?.click();");
        var keyboard = await AuditDiscoverKeyboardAsync(core);
        var message = GetString(before, "message");
        var ok = GetBool(before, "found")
            && GetInt(before, "rows") > 0
            && message.Length > 0
            && GetString(before, "title") == message
            && GetInt(before, "tickerCount") == 0
            && GetString(after, "text") == message
            && DictBool(keyboard, "ok");
        return new Dictionary<string, object?>
        {
            ["ok"] = ok,
            ["rows"] = GetInt(before, "rows"),
            ["message"] = message,
            ["title"] = GetString(before, "title"),
            ["tickerCount"] = GetInt(before, "tickerCount"),
            ["inspectorText"] = GetString(after, "text"),
            ["keyboard"] = keyboard,
            ["png"] = png,
        };
    }

    private async Task<Dictionary<string, object?>> AuditReducedMotionAsync(CoreWebView2 core)
    {
        await ClickTabTrustedAsync(core, "COMPONENTS");
        await Task.Delay(1_200);
        var original = await EvalAsync(
            core,
            "window.__NAI_TICKER__?.state?.().config.reducedMotion ?? 'system'");
        var originalMode = original is { ValueKind: JsonValueKind.String } originalValue
            ? originalValue.GetString() ?? "system"
            : "system";

        var usedEmulation = false;
        var fallback = false;
        if (originalMode == "system")
        {
            try
            {
                var media = JsonSerializer.Serialize(new Dictionary<string, object?>
                {
                    ["features"] = new object[]
                    {
                        new Dictionary<string, object?>
                        {
                            ["name"] = "prefers-reduced-motion",
                            ["value"] = "reduce",
                        },
                    },
                });
                await core.CallDevToolsProtocolMethodAsync("Emulation.setEmulatedMedia", media);
                usedEmulation = true;
            }
            catch
            {
                usedEmulation = false;
            }
        }
        if (!usedEmulation)
        {
            await EvalAsync(core, "window.__NAI_TICKER__.setConfig({reducedMotion:'on'})");
            fallback = true;
        }
        await Task.Delay(700);
        var snapshot = await EvalAsync(core, TickerSnapshotScript());
        var before = await EvalAsync(core, TickerSampleScript("COMPONENTS"));
        await Task.Delay(1_200);
        var after = await EvalAsync(core, TickerSampleScript("COMPONENTS"));
        var movement = AnalyzeTickerSamples(before, after).Movement;
        var entries = ReadTickerEntries(before);
        var staticStates = entries
            .Where((entry) => GetBool(entry, "overflow"))
            .All((entry) => GetString(entry, "state") is "static" or "disabled" or "suspended");

        if (usedEmulation)
        {
            await core.CallDevToolsProtocolMethodAsync(
                "Emulation.setEmulatedMedia",
                JsonSerializer.Serialize(new Dictionary<string, object?>
                {
                    ["features"] = Array.Empty<object>(),
                }));
        }
        else if (fallback)
        {
            await EvalAsync(
                core,
                $"window.__NAI_TICKER__.setConfig({{reducedMotion:{JsonSerializer.Serialize(originalMode)}}})");
        }
        await Task.Delay(700);
        var restored = await EvalAsync(
            core,
            "window.__NAI_TICKER__?.state?.().config.reducedMotion ?? 'system'");
        var restoredMode = restored is { ValueKind: JsonValueKind.String } restoredValue
            ? restoredValue.GetString() ?? "system"
            : "system";
        var ok = GetBool(snapshot, "reducedMotion")
            && staticStates
            && movement < 0.2
            && restoredMode == originalMode;
        return new Dictionary<string, object?>
        {
            ["ok"] = ok,
            ["usedSystemEmulation"] = usedEmulation,
            ["originalMode"] = originalMode,
            ["reducedMotion"] = GetBool(snapshot, "reducedMotion"),
            ["staticStates"] = staticStates,
            ["movementPx"] = Math.Round(movement, 2),
            ["restoredMode"] = restoredMode,
        };
    }

    private static (double viewport, double overflow, int count) PathGeometry(JsonElement? sample)    {
        var entries = ReadTickerEntries(sample);
        var count = 0;
        var viewport = 0d;
        var overflow = 0d;
        foreach (var entry in entries)
        {
            if (GetString(entry, "kind") != "path") continue;
            count += 1;
            if (count == 1)
            {
                viewport = GetDouble(entry, "viewportWidth");
                var content = GetDouble(entry, "contentWidth");
                overflow = Math.Max(0, content - viewport);
            }
        }
        return (viewport, overflow, count);
    }

    private static TickerSampleStats AnalyzeTickerSamples(JsonElement? first, JsonElement? second)
    {
        var a = ReadTickerEntries(first);
        var b = ReadTickerEntries(second);
        var overflowing = 0;
        var eligible = 0;
        var movement = 0d;
        for (var index = 0; index < a.Count; index += 1)
        {
            var overflow = GetBool(a[index], "overflow");
            if (overflow) overflowing += 1;
            if (GetBool(a[index], "eligible")) eligible += 1;
            if (!overflow || index >= b.Count) continue;
            if (!GetBool(a[index], "visible")) continue;
            var delta = Math.Abs(GetDouble(b[index], "x") - GetDouble(a[index], "x"));
            if (delta > movement) movement = delta;
        }

        var fittingStationary = true;
        foreach (var entry in a)
        {
            if (GetBool(entry, "overflow")) continue;
            var state = GetString(entry, "state");
            if (state is "scrolling" or "waiting" or "end-hold") fittingStationary = false;
        }

        var hiddenSuspended = true;
        if (first is { } sample
            && sample.ValueKind == JsonValueKind.Object
            && sample.TryGetProperty("hidden", out var hidden)
            && hidden.ValueKind == JsonValueKind.Array)
        {
            foreach (var group in hidden.EnumerateArray())
            {
                if (!group.TryGetProperty("states", out var states)
                    || states.ValueKind != JsonValueKind.Array)
                {
                    continue;
                }
                foreach (var state in states.EnumerateArray())
                {
                    if (state.GetString() is "scrolling" or "waiting" or "end-hold")
                    {
                        hiddenSuspended = false;
                    }
                }
            }
        }

        return new TickerSampleStats(
            a.Count,
            overflowing,
            eligible,
            movement,
            fittingStationary,
            hiddenSuspended,
            GetInt(first, "registered"),
            GetInt(first, "domEntries"));
    }

    private static List<JsonElement> ReadTickerEntries(JsonElement? sample)
    {
        var result = new List<JsonElement>();
        if (sample is not { } value
            || value.ValueKind != JsonValueKind.Object
            || !value.TryGetProperty("entries", out var entries)
            || entries.ValueKind != JsonValueKind.Array)
        {
            return result;
        }
        foreach (var entry in entries.EnumerateArray()) result.Add(entry);
        return result;
    }

    private static bool GetBool(JsonElement? element, string name)
    {
        return element is { } value
            && value.ValueKind == JsonValueKind.Object
            && value.TryGetProperty(name, out var property)
            && property.ValueKind == JsonValueKind.True;
    }

    private static double GetDouble(JsonElement? element, string name)
    {
        return element is { } value
            && value.ValueKind == JsonValueKind.Object
            && value.TryGetProperty(name, out var property)
            && property.ValueKind == JsonValueKind.Number
            && property.TryGetDouble(out var number)
            ? number
            : 0;
    }

    private static int GetInt(JsonElement? element, string name)
    {
        return element is { } value
            && value.ValueKind == JsonValueKind.Object
            && value.TryGetProperty(name, out var property)
            && property.ValueKind == JsonValueKind.Number
            && property.TryGetInt32(out var number)
            ? number
            : -1;
    }

    private static bool DictBool(Dictionary<string, object?> source, string key)
    {
        return source.TryGetValue(key, out var value) && value is true;
    }

    private static bool? NestedBool(
        Dictionary<string, object?>? source,
        string key,
        string childKey)
    {
        if (source is null || !source.TryGetValue(key, out var value)) return null;
        if (value is not Dictionary<string, object?> child) return null;
        return child.TryGetValue(childKey, out var nested) && nested is bool flag ? flag : null;
    }

    private static string GetString(JsonElement? element, string name)
    {
        return element is { } value
            && value.ValueKind == JsonValueKind.Object
            && value.TryGetProperty(name, out var property)
            && property.ValueKind == JsonValueKind.String
            ? property.GetString() ?? string.Empty
            : string.Empty;
    }

    private async Task<Dictionary<string, object?>> CapturePngAsync(CoreWebView2 core, string path)
    {
        using var memory = new MemoryStream();
        await core.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, memory);
        memory.Position = 0;

        int width;
        int height;
        using (var bitmap = new Bitmap(memory))
        {
            width = bitmap.Width;
            height = bitmap.Height;
        }

        memory.Position = 0;
        var parent = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
        await using (var file = File.Create(path))
        {
            await memory.CopyToAsync(file);
        }

        using var graphics = CreateGraphics();
        return new Dictionary<string, object?>
        {
            ["png"] = path,
            ["pixels"] = new Dictionary<string, object?>
            {
                ["width"] = width,
                ["height"] = height,
            },
            ["dpi"] = new Dictionary<string, object?>
            {
                ["x"] = graphics.DpiX,
                ["y"] = graphics.DpiY,
            },
            ["bytes"] = new FileInfo(path).Length,
        };
    }

    private static async Task<JsonElement?> EvalAsync(CoreWebView2 core, string script)
    {
        var raw = await core.ExecuteScriptAsync(script);
        if (string.IsNullOrWhiteSpace(raw) || raw == "null") return null;
        using var document = JsonDocument.Parse(raw);
        return document.RootElement.Clone();
    }

    private static string ClickTabScript(string label)
    {
        var quoted = JsonSerializer.Serialize(label);
        return $@"(function(){{
  const label = {quoted};
  const tabs = Array.from(document.querySelectorAll('.dv-tab'));
  const tab = tabs.find((t) => ((t.textContent || '').trim().toUpperCase() === label.toUpperCase()));
  if (!tab) return {{ clicked: false, label, tabs: tabs.map((t) => (t.textContent || '').trim()) }};
  const rect = tab.getBoundingClientRect();
  const opts = {{ bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, button: 0 }};
  try {{ tab.dispatchEvent(new PointerEvent('pointerdown', opts)); tab.dispatchEvent(new PointerEvent('pointerup', opts)); }} catch (e) {{}}
  try {{ tab.dispatchEvent(new MouseEvent('mousedown', opts)); tab.dispatchEvent(new MouseEvent('mouseup', opts)); }} catch (e) {{}}
  tab.click();
  return {{ clicked: true, label, active: tab.className }};
}})()";
    }

    private static string MeasureScript(string label)
    {
        var quoted = JsonSerializer.Serialize(label);
        var scroller = JsonSerializer.Serialize(ScrollerSelector(label));
        return $@"(function(){{
  const label = {quoted};
  const tabs = Array.from(document.querySelectorAll('.dv-tab'));
  const tab = tabs.find((t) => ((t.textContent || '').trim().toUpperCase() === label.toUpperCase()));
  const group = tab?.closest('.dv-groupview') || tab?.closest('.dv-tabs-and-actions-container')?.parentElement || null;
  const selectors = ['.dv-content-container', '.dv-vue-part', '.module-root', '.health-panel', '.storage-panel', '.components-panel', '.host-panel', '.health-scroll', '.storage-scroll', '.component-list', '.host-scroll'];
  const scope = group || document;
  function measure(el) {{
    if (!el) return null;
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {{
      tag: el.tagName.toLowerCase(),
      cls: typeof el.className === 'string' ? el.className : '',
      clientWidth: el.clientWidth,
      clientHeight: el.clientHeight,
      scrollWidth: el.scrollWidth,
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      rect: {{ x: rect.x, y: rect.y, width: rect.width, height: rect.height, bottom: rect.bottom }},
      display: cs.display,
      flex: cs.flex,
      height: cs.height,
      minHeight: cs.minHeight,
      minWidth: cs.minWidth,
      overflow: cs.overflow,
      overflowY: cs.overflowY,
      position: cs.position
    }};
  }}
  const nodes = {{}};
  for (const selector of selectors) nodes[selector] = measure(scope.querySelector(selector));
  const autoScrollers = group ? Array.from(group.querySelectorAll('*')).filter((el) => {{
    const cs = getComputedStyle(el);
    return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1;
  }}).slice(0, 12).map(measure) : [];
  return {{
    label,
    tab: measure(tab),
    group: measure(group),
    nodes,
    scrollerSelector: {scroller},
    scroller: measure(scope.querySelector({scroller})),
    autoScrollers,
    body: {{ clientHeight: document.documentElement.clientHeight, scrollHeight: document.documentElement.scrollHeight }}
  }};
}})()";
    }

    private static string ScrollToBottomScript(string label)
    {
        var quoted = JsonSerializer.Serialize(label);
        var scroller = JsonSerializer.Serialize(ScrollerSelector(label));
        return $@"(function(){{
  const label = {quoted};
  const tabs = Array.from(document.querySelectorAll('.dv-tab'));
  const tab = tabs.find((t) => ((t.textContent || '').trim().toUpperCase() === label.toUpperCase()));
  const group = tab?.closest('.dv-groupview') || tab?.closest('.dv-tabs-and-actions-container')?.parentElement || null;
  const scope = group || document;
  const scroller = scope.querySelector({scroller});
  if (!scroller) return {{ scrolled: false, reason: 'no designated scroller', label }};
  const before = {{ top: scroller.scrollTop, height: scroller.clientHeight, total: scroller.scrollHeight }};
  scroller.scrollTop = scroller.scrollHeight;
  const last = scroller.lastElementChild;
  const lastRect = last?.getBoundingClientRect() || null;
  const scrollerRect = scroller.getBoundingClientRect();
  return {{
    scrolled: true,
    label,
    before,
    after: {{ top: scroller.scrollTop, height: scroller.clientHeight, total: scroller.scrollHeight }},
    last: last ? {{ tag: last.tagName.toLowerCase(), cls: typeof last.className === 'string' ? last.className : '', text: (last.textContent || '').trim().slice(0, 160) }} : null,
    lastRect: lastRect ? {{ top: lastRect.top, bottom: lastRect.bottom }} : null,
    scrollerRect: {{ top: scrollerRect.top, bottom: scrollerRect.bottom }},
    finalElementVisible: !!lastRect && lastRect.bottom <= scrollerRect.bottom + 1 && lastRect.top >= scrollerRect.top - 1
  }};
}})()";
    }

    private static string TabRectScript(string label)
    {
        var quoted = JsonSerializer.Serialize(label);
        return $@"(function(){{
  const label = {quoted};
  const tabs = Array.from(document.querySelectorAll('.dv-tab'));
  const tab = tabs.find((t) => ((t.textContent || '').trim().toUpperCase() === label.toUpperCase()));
  if (!tab) return {{ found: false }};
  const rect = tab.getBoundingClientRect();
  return {{
    found: true,
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    active: tab.classList.contains('dv-active-tab'),
    cls: tab.className
  }};
}})()";
    }

    private async Task<Dictionary<string, object?>> ClickTabTrustedAsync(CoreWebView2 core, string label)
    {
        var before = await EvalAsync(core, TabRectScript(label));
        if (before is null || !GetBool(before, "found"))
        {
            var missing = await EvalAsync(core, ClickTabScript(label));
            return new Dictionary<string, object?> { ["clicked"] = false, ["missing"] = missing };
        }
        var x = GetDouble(before, "x");
        var y = GetDouble(before, "y");
        var pressed = JsonSerializer.Serialize(new Dictionary<string, object?>
        {
            ["type"] = "mousePressed",
            ["x"] = x,
            ["y"] = y,
            ["button"] = "left",
            ["clickCount"] = 1,
        });
        var released = JsonSerializer.Serialize(new Dictionary<string, object?>
        {
            ["type"] = "mouseReleased",
            ["x"] = x,
            ["y"] = y,
            ["button"] = "left",
            ["clickCount"] = 1,
        });
        await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", pressed);
        await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", released);
        await Task.Delay(700);
        var after = await EvalAsync(core, TabRectScript(label));
        var active = GetBool(after, "active");
        if (!active)
        {
            // Fallback for environments where synthetic trusted input is not
            // delivered to the Dockview tab strip.
            await EvalAsync(core, ClickTabScript(label));
            await Task.Delay(500);
            after = await EvalAsync(core, TabRectScript(label));
            active = GetBool(after, "active");
        }
        return new Dictionary<string, object?>
        {
            ["clicked"] = true,
            ["active"] = active,
            ["before"] = before,
            ["after"] = after,
        };
    }

    private static string CloseModuleCatalogScript()
    {
        return @"(function(){
  const overlay = document.querySelector('.catalog-overlay');
  if (!overlay) return { open: false };
  const close = overlay.querySelector('button[aria-label=""Close module catalog""]')
    || Array.from(overlay.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === 'CLOSE');
  if (close) close.click();
  // If this build re-opens the catalog asynchronously, hide the overlay for the
  // isolated ticker capture. This is a QA-only isolation step; the catalog
  // remains a separate concurrent feature.
  overlay.style.display = 'none';
  overlay.setAttribute('aria-hidden', 'true');
  return { open: true, clicked: !!close, hidden: true };
})()";
    }

    private static string TickerHoverRectScript(string label)
    {
        var quoted = JsonSerializer.Serialize(label);
        return $@"(function(){{
  const label = {quoted};
  const tabs = Array.from(document.querySelectorAll('.dv-tab'));
  const tab = tabs.find((t) => ((t.textContent || '').trim().toUpperCase() === label.toUpperCase()));
  const group = tab?.closest('.dv-groupview') || null;
  const scope = group || document;
  const el = Array.from(scope.querySelectorAll('[data-ticker-kind][data-ticker-overflow=""true""]'))[0];
  if (!el) return {{ found: false }};
  const rect = el.getBoundingClientRect();
  return {{
    found: true,
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    title: el.getAttribute('title') || '',
    text: ((el.querySelector('.nai-ticker__content')?.textContent) || '').trim().slice(0, 100)
  }};
}})()";
    }

    private static string TickerCopyRectScript(string label)
    {
        var quoted = JsonSerializer.Serialize(label);
        return $@"(function(){{
  const label = {quoted};
  const tabs = Array.from(document.querySelectorAll('.dv-tab'));
  const tab = tabs.find((t) => ((t.textContent || '').trim().toUpperCase() === label.toUpperCase()));
  const group = tab?.closest('.dv-groupview') || null;
  const scope = group || document;
  const el = Array.from(scope.querySelectorAll('[data-ticker-kind][data-ticker-overflow=""true""]'))[0];
  if (!el) return {{ found: false }};
  const button = el.querySelector('.nai-ticker__action');
  if (!button) return {{ found: false, title: el.getAttribute('title') || '' }};
  const rect = button.getBoundingClientRect();
  return {{
    found: true,
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    title: el.getAttribute('title') || ''
  }};
}})()";
    }

    private async Task<Dictionary<string, object?>> CaptureHoverEvidenceAsync(
        CoreWebView2 core,
        string outDir,
        string label)
    {
        var target = await EvalAsync(core, TickerHoverRectScript(label));
        if (target is null || !GetBool(target, "found"))
        {
            return new Dictionary<string, object?> { ["found"] = false };
        }
        var x = GetDouble(target, "x");
        var y = GetDouble(target, "y");
        await DispatchMouseEventAsync(core, "mouseMoved", x, y);
        await Task.Delay(400);
        var capture = await CapturePngAsync(core, Path.Combine(outDir, "ticker-storage-hover.png"));

        var title = GetString(target, "title");
        var copyButton = await EvalAsync(core, TickerCopyRectScript(label));
        var clipboard = string.Empty;
        var buttonText = string.Empty;
        var copyError = string.Empty;
        var copyCapture = new Dictionary<string, object?>();
        var copyOk = false;
        if (GetBool(copyButton, "found"))
        {
            var bx = GetDouble(copyButton, "x");
            var by = GetDouble(copyButton, "y");
            await DispatchMouseEventAsync(core, "mouseMoved", bx, by);
            await Task.Delay(250);
            try
            {
                System.Windows.Forms.Clipboard.Clear();
                var pressed = JsonSerializer.Serialize(new Dictionary<string, object?>
                {
                    ["type"] = "mousePressed",
                    ["x"] = bx,
                    ["y"] = by,
                    ["button"] = "left",
                    ["clickCount"] = 1,
                });
                var released = JsonSerializer.Serialize(new Dictionary<string, object?>
                {
                    ["type"] = "mouseReleased",
                    ["x"] = bx,
                    ["y"] = by,
                    ["button"] = "left",
                    ["clickCount"] = 1,
                });
                await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", pressed);
                await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", released);
                await Task.Delay(500);
                clipboard = System.Windows.Forms.Clipboard.GetText();
            }
            catch (Exception ex)
            {
                copyError = $"{ex.GetType().Name}: {ex.Message}";
            }
            copyCapture = await CapturePngAsync(
                core,
                Path.Combine(outDir, "ticker-storage-copy.png"));
            copyOk = clipboard.Length > 0 && clipboard == title;
        }
        await DispatchMouseEventAsync(core, "mouseMoved", 4, 4);
        await Task.Delay(200);
        return new Dictionary<string, object?>
        {
            ["found"] = true,
            ["title"] = title,
            ["text"] = GetString(target, "text"),
            ["png"] = capture,
            ["copy"] = new Dictionary<string, object?>
            {
                ["buttonFound"] = GetBool(copyButton, "found"),
                ["ok"] = copyOk,
                ["clipboard"] = clipboard,
                ["error"] = copyError,
                ["png"] = copyCapture,
            },
        };
    }

    private static async Task DispatchMouseEventAsync(
        CoreWebView2 core,
        string type,
        double x,
        double y)
    {
        var payload = JsonSerializer.Serialize(new Dictionary<string, object?>
        {
            ["type"] = type,
            ["x"] = x,
            ["y"] = y,
            ["button"] = "none",
            ["clickCount"] = 0,
        });
        await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", payload);
    }

    private static string TickerSampleScript(string label)
    {
        var quoted = JsonSerializer.Serialize(label);
        return $@"(function(){{
  const label = {quoted};
  const tabs = Array.from(document.querySelectorAll('.dv-tab'));
  const tab = tabs.find((t) => ((t.textContent || '').trim().toUpperCase() === label.toUpperCase()));
  const group = tab?.closest('.dv-groupview') || null;
  const scope = group || document;
  function read(el) {{
    const viewport = el.querySelector('.nai-ticker__viewport');
    const content = el.querySelector('.nai-ticker__content');
    const style = content ? getComputedStyle(content) : null;
    let x = 0;
    if (style && style.transform && style.transform !== 'none') {{
      const match = style.transform.match(/matrix\(([^)]+)\)/);
      if (match) {{
        const parts = match[1].split(',').map(Number);
        x = Math.abs(parts[4] || 0);
      }}
    }}
    return {{
      kind: el.dataset.tickerKind || '',
      state: el.dataset.tickerState || '',
      overflow: el.dataset.tickerOverflow === 'true',
      eligible: el.dataset.tickerEligible === 'true',
      visible: !!(el.checkVisibility ? el.checkVisibility({{ checkOpacity: false, checkVisibilityCSS: true }}) : el.offsetParent !== null),
      text: ((content?.textContent) || el.textContent || '').trim().slice(0, 220),
      title: el.getAttribute('title') || '',
      viewportWidth: viewport?.clientWidth || 0,
      contentWidth: content?.scrollWidth || 0,
      x
    }};
  }}
  const entries = Array.from(scope.querySelectorAll('[data-ticker-kind]')).map(read);
  const snapshot = window.__NAI_TICKER__?.snapshot?.() || null;
  const hidden = (snapshot?.entries || [])
    .filter((entry) => entry.visible === false)
    .map((entry) => ({{ state: entry.state, category: entry.category, x: entry.x }}));
  return {{
    label,
    found: !!group,
    entries,
    hidden,
    registered: snapshot?.entries?.length ?? -1,
    domEntries: document.querySelectorAll('[data-ticker-kind]').length
  }};
}})()";
    }

    private static string TickerSnapshotScript()
    {
        return @"(function(){
  return window.__NAI_TICKER__?.snapshot?.() || { available: false };
})()";
    }

    private static string OpenTickerSettingsScript()
    {
        return @"(function(){
  const chip = document.querySelector('.ticker-chip');
  if (!chip) return { found: false };
  if (chip.getAttribute('aria-expanded') !== 'true') chip.click();
  return { found: true };
})()";
    }

    private static string ClickTickerActionScript(string label)
    {
        var quoted = JsonSerializer.Serialize(label);
        return $@"(function(){{
  const label = {quoted};
  const buttons = Array.from(document.querySelectorAll('.ticker-settings button'));
  const button = buttons.find((b) => ((b.textContent || '').trim().toUpperCase() === label.toUpperCase()));
  if (!button) return {{ clicked: false, labels: buttons.map((b) => (b.textContent || '').trim()) }};
  button.click();
  return {{ clicked: true, label }};
}})()";
    }

    private static string CloseTickerSettingsScript()
    {
        return @"(function(){
  const close = document.querySelector('.ticker-settings__close');
  if (close) close.click();
  return { closed: !!close };
})()";
    }

    private static string ScrollPanelScript(string label)
    {
        var quoted = JsonSerializer.Serialize(label);
        var selector = JsonSerializer.Serialize(PanelScrollerSelector(label));
        var mode = JsonSerializer.Serialize(PanelScrollMode(label));
        return $@"(function(){{
  const label = {quoted};
  const selector = {selector};
  const mode = {mode};
  const tabs = Array.from(document.querySelectorAll('.dv-tab'));
  const tab = tabs.find((t) => ((t.textContent || '').trim().toUpperCase() === label.toUpperCase()));
  const group = tab?.closest('.dv-groupview') || null;
  const scope = group || document;
  const el = scope.querySelector(selector) || scope.querySelector('.nai-scroll');
  if (!el) return {{ scrolled: false, selector }};
  el.scrollTop = mode === 'bottom' ? el.scrollHeight : 0;
  return {{ scrolled: true, selector, mode, top: el.scrollTop, client: el.clientHeight, total: el.scrollHeight }};
}})()";
    }

    private static string PanelScrollerSelector(string label) => label switch
    {
        "HEALTH & STREAM" => ".health-scroll",
        "STORAGE" => ".storage-scroll",
        "COMPONENTS" => ".component-list",
        "REQUEST → RESPONSE TRACES" => ".traces-scroll",
        "EXECUTION CHAIN" => ".chain-scroll",
        "ERROR INTELLIGENCE" => ".group-scroll",
        "HOST & GPU" => ".host-scroll",
        _ => ".nai-scroll",
    };

    private static string PanelScrollMode(string label) => label switch
    {
        "HEALTH & STREAM" => "bottom",
        "COMPONENTS" => "bottom",
        _ => "top",
    };

    private static string SearchSubmitScript(string query)
    {
        var quotedQuery = JsonSerializer.Serialize(query);
        return $@"(function(){{
  const input = document.querySelector('#global-query-input');
  const form = input?.closest('form');
  if (!input || !form) return {{ ok: false, error: 'global query input missing' }};
  input.value = {quotedQuery};
  input.dispatchEvent(new Event('input', {{ bubbles: true }}));
  form.requestSubmit();
  return {{ ok: true, query: input.value }};
}})()";
    }

    private const string SearchStateScript = """
        (() => {
          const input = document.querySelector('#global-query-input');
          const status = document.querySelector('#global-query-status');
          const viewState = document.querySelector('.view-state__label');
          const rows = Array.from(document.querySelectorAll('.log-row'));
          return {
            query: input ? input.value : null,
            status: status ? (status.textContent || '').trim() : null,
            viewState: viewState ? (viewState.textContent || '').trim() : null,
            visibleRows: rows.length,
            firstRow: rows.length > 0 ? (rows[0].textContent || '').trim().slice(0, 160) : null,
          };
        })()
        """;

    private static string ScrollerSelector(string label) => label switch
    {
        "HEALTH & STREAM" => ".health-scroll",
        "STORAGE" => ".storage-scroll",
        "COMPONENTS" => ".component-list",
        "HOST & GPU" => ".host-scroll",
        _ => ".nai-scroll",
    };

    private static string Slug(string label) => label.ToLowerInvariant()
        .Replace(" & ", "-")
        .Replace("→", "to")
        .Replace('&', '-')
        .Replace(' ', '-');
}

internal sealed record Options(
    string Url,
    string OutPath,
    int WaitMs,
    string? UserDataDir,
    int Width,
    int Height,
    bool AuditScroll,
    bool AuditTicker,
    bool AuditDiscover,
    bool AuditContrast,
    bool AuditDock,
    bool AuditDockCompound,
    bool AuditPreviewSecurity,
    string? PreviewAppId,
    bool ApprovedFdc3,
    bool AuditFdc3Intent,
    string? TraceId,
    bool InjectTauriIpcBridge,
    bool RequireExtensions,
    string? SearchQuery,
    string? OutDir)
{
    public static Options Parse(string[] args)
    {
        string? url = null;
        string? output = null;
        string? userDataDir = null;
        string? outDir = null;
        var waitMs = 5_000;
        var width = 1600;
        var height = 1000;
        var audit = false;
        var auditContrast = false;
        var auditTicker = false;
        var auditDiscover = false;
        var auditDock = false;
        var auditDockCompound = false;
        var auditPreviewSecurity = false;
        string? previewAppId = null;
        var approvedFdc3 = false;
        var auditFdc3Intent = false;
        string? traceId = null;
        var injectTauriIpcBridge = false;
        var requireExtensions = false;
        string? searchQuery = null;

        for (var i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--url":
                    url = Value(args, ref i);
                    break;
                case "--out":
                    output = Value(args, ref i);
                    break;
                case "--out-dir":
                    outDir = Value(args, ref i);
                    break;
                case "--wait-ms":
                    var rawWait = Value(args, ref i);
                    if (!int.TryParse(rawWait, out waitMs) || waitMs < 0 || waitMs > 120_000)
                    {
                        throw new ArgumentException("--wait-ms must be an integer in 0..120000");
                    }
                    break;
                case "--width":
                    var rawWidth = Value(args, ref i);
                    if (!int.TryParse(rawWidth, out width) || width < 320 || width > 7680)
                    {
                        throw new ArgumentException("--width must be an integer in 320..7680");
                    }
                    break;
                case "--height":
                    var rawHeight = Value(args, ref i);
                    if (!int.TryParse(rawHeight, out height) || height < 240 || height > 4320)
                    {
                        throw new ArgumentException("--height must be an integer in 240..4320");
                    }
                    break;
                case "--user-data-dir":
                    userDataDir = Value(args, ref i);
                    break;
                case "--audit-scroll":
                    audit = true;
                    break;
                case "--audit-ticker":
                    auditTicker = true;
                    break;
                case "--audit-discover":
                    auditDiscover = true;
                    break;
                case "--audit-contrast":
                    auditContrast = true;
                    break;
                case "--audit-dock":
                    auditDock = true;
                    break;
                case "--audit-dock-compound":
                    auditDockCompound = true;
                    break;
                case "--audit-preview-security":
                    auditPreviewSecurity = true;
                    break;
                case "--preview-app":
                    previewAppId = Value(args, ref i);
                    break;
                case "--approved-fdc3":
                    approvedFdc3 = true;
                    break;
                case "--audit-fdc3-intent":
                    auditFdc3Intent = true;
                    break;
                case "--trace-id":
                    traceId = Value(args, ref i);
                    break;
                case "--inject-tauri-ipc-bridge":
                    injectTauriIpcBridge = true;
                    break;
                case "--require-extensions":
                    requireExtensions = true;
                    break;
                case "--search-query":
                    searchQuery = Value(args, ref i);
                    break;
                default:
                    throw new ArgumentException($"unknown argument: {args[i]}");
            }
        }

        if (string.IsNullOrWhiteSpace(url))
        {
            throw new ArgumentException("--url is required");
        }
        if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed)
            || (parsed.Scheme != Uri.UriSchemeHttp && parsed.Scheme != Uri.UriSchemeHttps))
        {
            throw new ArgumentException("--url must be an absolute http(s) URL");
        }
        if (string.IsNullOrWhiteSpace(output))
        {
            throw new ArgumentException("--out is required");
        }

        return new Options(url, output, waitMs, userDataDir, width, height, audit, auditTicker, auditDiscover, auditContrast, auditDock, auditDockCompound, auditPreviewSecurity, previewAppId, approvedFdc3, auditFdc3Intent, traceId, injectTauriIpcBridge, requireExtensions, searchQuery, outDir);
    }

    private static string Value(string[] args, ref int index)
    {
        var flag = args[index];
        index++;
        if (index >= args.Length)
        {
            throw new ArgumentException($"missing value for {flag}");
        }
        return args[index];
    }
}
