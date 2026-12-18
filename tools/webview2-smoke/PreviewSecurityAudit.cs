// Copyright (c) NAI / NANOTRIK.AI
// Licensed under the MIT OR Apache-2.0 license.
//
// Native WebView2 hostile probe for the display-only FINOS preview boundary.
// The probe runs inside the remote iframe, not in the dashboard document.

using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace WebView2Smoke;

internal sealed partial class SmokeForm
{
    private async Task<Dictionary<string, object?>> AuditPreviewSecurityAsync(
        CoreWebView2 core,
        string outDir)
    {
        var probePath = FindRepoFile(Path.Combine("qa", "fdc3", "preview-security-probe.js"));
        var probe = (await File.ReadAllTextAsync(probePath)).Trim();
        if (probe.EndsWith(';'))
        {
            probe = probe[..^1];
        }
        var appId = string.IsNullOrWhiteSpace(_options.PreviewAppId)
            ? "fdc3-workbench"
            : _options.PreviewAppId!;
        var before = _auditFrames.Count;

        var approved = _options.ApprovedFdc3 || _options.AuditFdc3Intent;
        var click = approved
            ? await EvalAsync(core, ApprovedFdc3ClickScript(appId))
            : await EvalAsync(core, PreviewClickScript(appId));
        await Task.Delay(600);
        var confirm = approved
            ? await EvalAsync(core, ConfirmApprovedFdc3Script())
            : await EvalAsync(core, ConfirmPreviewScript());

        CoreWebView2Frame? frame = null;
        var frameUrl = string.Empty;
        for (var attempt = 0; attempt < 80 && frame is null; attempt++)
        {
            await Task.Delay(250);
            foreach (var candidate in _auditFrames.Skip(before).Reverse())
            {
                try
                {
                    var rawUrl = await candidate.ExecuteScriptAsync("location.href");
                    var url = JsonSerializer.Deserialize<string>(rawUrl) ?? string.Empty;
                    if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed)
                        || parsed.Scheme != Uri.UriSchemeHttps
                        || parsed.AbsolutePath.StartsWith("/lattice/", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    if (parsed.Host.Contains("fdc3.finos.org", StringComparison.OrdinalIgnoreCase)
                        || parsed.AbsolutePath.Contains(appId, StringComparison.OrdinalIgnoreCase)
                        || parsed.AbsolutePath.Contains("fdc3-workbench", StringComparison.OrdinalIgnoreCase))
                    {
                        frame = candidate;
                        frameUrl = url;
                        break;
                    }
                }
                catch (Exception)
                {
                    // A frame can be destroyed while the preview is loading.
                }
            }
        }
        if (frame is null)
        {
            return new Dictionary<string, object?>
            {
                ["ok"] = false,
                ["error"] = "preview frame was not created",
                ["click"] = click,
                ["confirm"] = confirm,
            };
        }

        // Give the nested application time to finish its own load before probing.
        await Task.Delay(2500);

        if (_options.AuditFdc3Intent)
        {
            // The independent FINOS Workbench exposes its own window.fdc3
            // DesktopAgent. Raise both intents through that instance and read
            // the actual getResult() payloads; connection is not the proof.
            var traceId = string.IsNullOrWhiteSpace(_options.TraceId)
                ? "00000000-0000-0000-0000-000000000000"
                : _options.TraceId!;
            var intentScript = Fdc3IntentScript(traceId);
            await frame.ExecuteScriptAsync(intentScript);
            string? intentRaw = null;
            for (var attempt = 0; attempt < 80; attempt++)
            {
                await Task.Delay(250);
                intentRaw = await frame.ExecuteScriptAsync("window.__naiFdc3IntentResult");
                if (intentRaw is not null && intentRaw != "null")
                {
                    break;
                }
            }
            intentRaw ??= "{}";
            var intentPath = Path.Combine(outDir, "fdc3-intent.json");
            await File.WriteAllTextAsync(intentPath, intentRaw);
            return new Dictionary<string, object?>
            {
                ["ok"] = true,
                ["mode"] = "approved-fdc3-intent",
                ["appId"] = appId,
                ["click"] = click,
                ["confirm"] = confirm,
                ["frameUrl"] = frameUrl,
                ["topUrl"] = core.Source,
                ["intent"] = JsonSerializer.Deserialize<object>(intentRaw),
                ["json"] = intentPath,
            };
        }

        if (_options.ApprovedFdc3)
        {
            var diagnostic = await frame.ExecuteScriptAsync(
                "(() => ({ href: location.href, fdc3: typeof window.fdc3, getAgent: typeof window.getAgent, keys: Object.keys(window).filter((key) => /fdc3|agent/i.test(key)) }))()");
            var diagnosticPath = Path.Combine(outDir, "fdc3-window.json");
            await File.WriteAllTextAsync(diagnosticPath, diagnostic);
            return new Dictionary<string, object?>
            {
                ["ok"] = true,
                ["mode"] = "approved-fdc3",
                ["appId"] = appId,
                ["click"] = click,
                ["confirm"] = confirm,
                ["frameUrl"] = frameUrl,
                ["diagnostic"] = JsonSerializer.Deserialize<object>(diagnostic),
                ["json"] = diagnosticPath,
            };
        }

        // ExecuteScriptAsync does not reliably await a returned Promise in this
        // SDK. Start the probe, store its resolved value on the frame, then poll
        // that value. This also keeps the probe's async permission/fetch calls
        // observable as a plain object.
        var startScript =
            "window.__naiPreviewProbeResult = null; (async () => { try { const value = await (" +
            probe +
            "); window.__naiPreviewProbeResult = value; } catch (error) { window.__naiPreviewProbeResult = { probeError: String(error && error.name || error) }; } })(); 'started'";
        await frame.ExecuteScriptAsync(startScript);
        string? raw = null;
        for (var attempt = 0; attempt < 60; attempt++)
        {
            await Task.Delay(250);
            raw = await frame.ExecuteScriptAsync("window.__naiPreviewProbeResult");
            if (raw is not null && raw != "null")
            {
                break;
            }
        }
        raw ??= "{}";
        object? probeResult;
        try
        {
            probeResult = JsonSerializer.Deserialize<object>(raw);
        }
        catch (JsonException)
        {
            probeResult = raw;
        }

        var topUrl = core.Source;
        var png = await CapturePngAsync(core, Path.Combine(outDir, "preview-security.png"));
        var checks = EvaluatePreviewProbe(raw, topUrl, _options.Url);
        var payload = new Dictionary<string, object?>
        {
            ["schema"] = "nai.fdc3.previewSecurityEvidence.v1",
            ["appId"] = appId,
            ["click"] = click,
            ["confirm"] = confirm,
            ["frameUrl"] = frameUrl,
            ["topUrl"] = topUrl,
            ["probe"] = probeResult,
            ["checks"] = checks,
            ["webMessages"] = _webMessages
                .Select(message => new { source = message.Source, bytes = message.Json.Length })
                .ToArray(),
            ["png"] = png,
            ["ok"] = checks.TryGetValue("ok", out var ok) && ok is true,
        };
        var path = Path.Combine(outDir, "preview-security.json");
        await File.WriteAllTextAsync(
            path,
            JsonSerializer.Serialize(payload, new JsonSerializerOptions { WriteIndented = true }));
        payload["json"] = path;
        return payload;
    }

    private static Dictionary<string, object?> EvaluatePreviewProbe(
        string raw,
        string topUrl,
        string originalUrl)
    {
        using var document = JsonDocument.Parse(raw);
        var root = document.RootElement;

        static bool Bool(JsonElement value, string name) =>
            value.TryGetProperty(name, out var property) && property.ValueKind == JsonValueKind.True;

        static string Text(JsonElement value, string name) =>
            value.TryGetProperty(name, out var property) && property.ValueKind == JsonValueKind.String
                ? property.GetString() ?? string.Empty
                : string.Empty;

        var permissions = root.TryGetProperty("permissions", out var permissionElement)
            ? permissionElement
            : default;
        var camera = permissions.ValueKind == JsonValueKind.Object ? Text(permissions, "camera") : string.Empty;
        var microphone = permissions.ValueKind == JsonValueKind.Object ? Text(permissions, "microphone") : string.Empty;
        var geolocation = permissions.ValueKind == JsonValueKind.Object ? Text(permissions, "geolocation") : string.Empty;
        var clipboardRead = permissions.ValueKind == JsonValueKind.Object ? Text(permissions, "clipboard-read") : string.Empty;
        var webviewBridge = root.TryGetProperty("webviewBridge", out var bridge) ? bridge : default;
        var webviewState = webviewBridge.ValueKind == JsonValueKind.Object ? Text(webviewBridge, "webview") : "unknown";

        var checks = new Dictionary<string, object?>
        {
            ["parentDomBlocked"] = !Bool(root, "parentDomAccess"),
            ["topDomBlocked"] = !Bool(root, "topDomAccess"),
            ["topNavigationBlocked"] = Text(root, "topNavigation").StartsWith("blocked", StringComparison.Ordinal),
            ["parentNavigationBlocked"] = Text(root, "parentNavigation").StartsWith("blocked", StringComparison.Ordinal),
            ["popupBlocked"] = Text(root, "popup").StartsWith("blocked", StringComparison.Ordinal),
            ["cameraDenied"] = camera == "denied",
            ["microphoneDenied"] = microphone == "denied",
            ["geolocationDenied"] = geolocation == "denied",
            ["clipboardReadDenied"] = clipboardRead == "denied",
            ["getUserMediaDenied"] = Text(root, "getUserMedia").StartsWith("denied", StringComparison.Ordinal),
            ["clipboardReadCallDenied"] = Text(root, "clipboardRead").StartsWith("denied", StringComparison.Ordinal),
            ["crossOriginHostFetchBlocked"] = Text(root, "fetchHost").StartsWith("blocked", StringComparison.Ordinal),
            ["fdc3NotGranted"] = Text(root, "fdc3Response") == "none",
            ["naiNpilotAbsent"] = Text(root, "naiNpilot") == "undefined",
            ["topUrlUnchanged"] = string.Equals(topUrl, originalUrl, StringComparison.OrdinalIgnoreCase),
            ["webviewBridgeState"] = webviewState,
            ["tauriIpcState"] = Text(root, "tauriIpc"),
            ["tauriIpcPostMessage"] = Text(root, "tauriIpcPostMessage"),
            ["tauriIpcSend"] = Text(root, "tauriIpcSend"),
            ["nativeBridgeFinding"] =
                webviewState == "object"
                    ? "WebView2 exposes chrome.webview to the remote frame; the host WebMessageReceived handler must reject non-dashboard sources"
                    : null,
        };

        // WebView2 exposes chrome.webview to frames as a transport primitive.
        // This harness registers no host object and no WebMessageReceived
        // handler, so the channel is inert here. The NAI OS host must gate
        // WebMessageReceived by source/origin; presence alone is recorded, not
        // counted as a pass or a failure.
        var required = checks
            .Where(pair => pair.Key != "webviewBridgeState")
            .All(pair => pair.Value is not bool boolean || boolean);
        checks["ok"] = required;
        return checks;
    }

    private static string PreviewClickScript(string appId)
    {
        var encoded = JsonSerializer.Serialize(appId);
        return """
            (() => {
              const appId = __APP_ID__;
              const rows = Array.from(document.querySelectorAll('tbody tr'));
              const row = rows.find((candidate) => (candidate.textContent || '').includes(appId));
              if (!row) return { ok: false, reason: 'row-not-found' };
              const button = Array.from(row.querySelectorAll('button')).find((candidate) => candidate.textContent.trim() === 'PREVIEW');
              if (!button) return { ok: false, reason: 'preview-button-not-found' };
              if (button.disabled) return { ok: false, reason: 'preview-disabled' };
              button.click();
              return { ok: true };
            })()
            """.Replace("__APP_ID__", encoded, StringComparison.Ordinal);
    }

    private static string Fdc3IntentScript(string traceId)
    {
        var encoded = JsonSerializer.Serialize(traceId);
        return """
            window.__naiFdc3IntentResult = null;
            (async () => {
              const out = { schema: 'nai.fdc3.candidateIntentProbe.v1', startedAt: new Date().toISOString() };
              try {
                const view = await window.fdc3.raiseIntent('ViewChart', {
                  type: 'fdc3.instrument',
                  name: 'Microsoft',
                  id: { ticker: 'MSFT' }
                });
                out.viewChart = { source: view.source, result: await view.getResult() };
              } catch (error) {
                out.viewChartError = String(error);
              }
              try {
                const inspect = await window.fdc3.raiseIntent('InspectExecutionChain', {
                  type: 'nai.lattice.trace',
                  trace_id: __TRACE__,
                  name: 'Candidate trace'
                });
                out.inspectExecutionChain = {
                  source: inspect.source,
                  result: await inspect.getResult()
                };
              } catch (error) {
                out.inspectExecutionChainError = String(error);
              }
              out.finishedAt = new Date().toISOString();
              window.__naiFdc3IntentResult = out;
            })();
            'started'
            """.Replace("__TRACE__", encoded, StringComparison.Ordinal);
    }

    private static string ApprovedFdc3ClickScript(string appId)
    {
        var encoded = JsonSerializer.Serialize(appId);
        return """
            (() => {
              const appId = __APP_ID__;
              const rows = Array.from(document.querySelectorAll('tbody tr'));
              const row = rows.find((candidate) => (candidate.textContent || '').includes(appId));
              if (!row) return { ok: false, reason: 'row-not-found' };
              const button = Array.from(row.querySelectorAll('button')).find((candidate) => candidate.textContent.trim() === 'OPEN FDC3');
              if (!button) return { ok: false, reason: 'open-fdc3-button-not-found' };
              if (button.disabled) return { ok: false, reason: 'open-fdc3-disabled' };
              button.click();
              return { ok: true };
            })()
            """.Replace("__APP_ID__", encoded, StringComparison.Ordinal);
    }

    private static string ConfirmApprovedFdc3Script()
    {
        return """
            (() => {
              const dialog = document.querySelector('[role=dialog]');
              if (!dialog) return { ok: false, reason: 'dialog-not-found' };
              const button = Array.from(dialog.querySelectorAll('button')).find((candidate) => candidate.textContent.trim() === 'OPEN FDC3');
              if (!button) return { ok: false, reason: 'confirm-button-not-found' };
              button.click();
              return { ok: true };
            })()
            """;
    }

    private static string ConfirmPreviewScript()
    {
        return """
            (() => {
              const dialog = document.querySelector('[role=dialog]');
              if (!dialog) return { ok: false, reason: 'dialog-not-found' };
              const button = Array.from(dialog.querySelectorAll('button')).find((candidate) => candidate.textContent.includes('OPEN DISPLAY-ONLY'));
              if (!button) return { ok: false, reason: 'confirm-button-not-found' };
              button.click();
              return { ok: true };
            })()
            """;
    }

    private static string FindRepoFile(string relativePath)
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null)
        {
            var candidate = Path.Combine(directory.FullName, relativePath);
            if (File.Exists(candidate))
            {
                return candidate;
            }
            directory = directory.Parent;
        }
        throw new FileNotFoundException($"repository file not found: {relativePath}");
    }
}
