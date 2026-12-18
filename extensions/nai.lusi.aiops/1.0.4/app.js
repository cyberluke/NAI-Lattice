(function() {
	// packages/lattice-dashboard/src/npilot/bridge.ts
	/**
	* LUSI AIOps cross-repo contract (owned by the Seelen-UI workstream).
	*
	* Lattice only defines and consumes this surface: it never invokes a Tauri
	* command, shell, pip, or config mutation directly. The context is deliberately
	* small — engine state, published lane metadata, discovery path, sample time and
	* a bounded diagnosis — and never carries raw telemetry records, tokens or
	* credentials. `backend` collapses LUSI's backend/provider alternatives into the
	* one contract field; callers must not infer a ready lane from model presence.
	*/
	var NPILOT_AIOPS_PROMPT_LIMIT = 2e3;
	var NPILOT_AIOPS_CONTEXT_BYTES = 12288;
	// packages/lattice-dashboard/src/modules/aiops/aiops.ts
	/**
	* Lanes the current LUSI models/v1 contract publishes. An absent lane is
	* reported as unknown; optional lanes are never assumed healthy or broken.
	*/
	var AIOPS_EXPECTED_LANES = [
		"chat",
		"vision",
		"stt",
		"tts",
		"ocr",
		"embeddings",
		"rerank"
	];
	var MAX_LANES = 32;
	var MAX_DIAGNOSIS = 16;
	var MAX_DIAGNOSIS_CHARS = 320;
	var MAX_FIELD_CHARS = 240;
	function bounded(value, limit) {
		if (value === null) return null;
		const trimmed = value.trim();
		if (trimmed.length === 0) return null;
		return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
	}
	function pushDiagnosis(target, message) {
		if (target.length >= MAX_DIAGNOSIS) return;
		const text = bounded(message, MAX_DIAGNOSIS_CHARS);
		if (text === null) return;
		if (!target.includes(text)) target.push(text);
	}
	function laneState(engineState, available) {
		if (engineState !== "live") return "stale";
		if (available === true) return "ready";
		if (available === false) return "unavailable";
		return "unknown";
	}
	/**
	* Maps the stable LUSI lane detail codes to an operator-facing diagnosis. The
	* original detail remains visible on the lane; this only explains it.
	*/
	function detailDiagnosis(lane, detail) {
		if (detail === null) return null;
		const code = detail.trim();
		if (code.length === 0) return null;
		const upper = code.toUpperCase();
		if (upper.includes("TTS_RUNTIME_MISSING")) return `${lane}: runtime missing (TTS_RUNTIME_MISSING) — the optional Supertonic runtime is not installed. Model/config presence is not readiness; repair belongs to N-Pilot.`;
		if (upper.includes("TTS_MODELS_MISSING")) return `${lane}: model/weights missing (TTS_MODELS_MISSING) — the Supertonic-3 weights are not available locally; do not present this lane as ready.`;
		if (upper.includes("TTS_BUSY")) return `${lane}: transient TTS_BUSY — the engine is busy, not missing; re-check after the current job completes.`;
		if (upper.includes("BEEHIVE_NOT_RUNNING")) return `${lane}: engine is provisioned but not running — start the owned Beehive engine or run the provision command; Lattice did not start it.`;
		if (upper.includes("RETRIEVAL_MODELS_MISSING")) return `${lane}: model/config missing (RETRIEVAL_MODELS_MISSING) — Qwen3 embedding/rerank OpenVINO IR files are absent; install them through the owning setup flow.`;
		if (upper.includes("CHAT_MODEL_UNCONFIGURED")) return `${lane}: model config missing (CHAT_MODEL_UNCONFIGURED) — no chat model is configured.`;
		if (upper.includes("CHAT_UPSTREAM_UNCONFIGURED")) return `${lane}: upstream config missing (CHAT_UPSTREAM_UNCONFIGURED) — no OpenAI-compatible upstream is configured.`;
		if (upper.includes("OV_RUNTIME_NOT_FOUND")) return `${lane}: runtime missing (OV_RUNTIME_NOT_FOUND) — the OpenVINO runtime/interpreter is not installed or not discoverable.`;
		if (upper.includes("LUSI_LANE_UNBUNDLED")) return `${lane}: lane intentionally unbundled/disabled (LUSI_LANE_UNBUNDLED) — not a runtime fault.`;
		if (/MISSING|NOT_FOUND|NOT PRESENT|UNCONFIGURED|NOT INSTALLED/.test(upper)) return `${lane}: missing model/config/runtime reported by LUSI (${code.slice(0, 120)}).`;
		if (upper.includes("PROBE_FAILED")) return `${lane}: discovery probe failed (${code.slice(0, 120)}); availability is unproven.`;
		return null;
	}
	function laneReason(state, lane) {
		if (state === "ready") {
			if (lane.model === null) return `${lane.lane}: reports ready without a model identity; treat readiness as unverified.`;
			return null;
		}
		if (state === "stale") return `${lane.lane}: engine is not live; its published availability is stale.`;
		const mapped = detailDiagnosis(lane.lane, lane.detail);
		if (mapped !== null) return mapped;
		if (state === "unavailable") {
			if (lane.detail !== null) return `${lane.lane}: unavailable — ${bounded(lane.detail, 160)}; cause not mapped.`;
			return `${lane.lane}: unavailable with no detail; cause unknown (no repair is inferred).`;
		}
		return `${lane.lane}: availability not published (null); state is unknown, not healthy.`;
	}
	function buildAiopsView(lusi) {
		if (lusi === null) return {
			present: false,
			state: "unknown",
			protocol: null,
			version: null,
			port: null,
			apiVersion: null,
			instanceId: null,
			pid: null,
			contractHash: null,
			baseUrl: null,
			modelsUrl: null,
			apis: [],
			ollamaCompat: null,
			sampledAt: null,
			discoveryPath: null,
			reason: null,
			lanes: [],
			nonReady: 0,
			orchestrator: null,
			orchestratorFindings: [],
			diagnosis: ["LUSI discovery is absent from host metrics: engine state, lanes and models are unknown, not healthy. Host & GPU reports the same absence."]
		};
		const engineState = bounded(lusi.state, 40) ?? "unknown";
		const lanes = Object.entries(lusi.capabilities).filter(([lane]) => lane.length > 0 && lane.length <= 60).slice(0, MAX_LANES).map(([lane, capability]) => {
			const state = laneState(engineState, capability.available);
			const view = {
				lane,
				available: capability.available,
				model: bounded(capability.model, MAX_FIELD_CHARS),
				device: bounded(capability.device, 80),
				backend: bounded(capability.backend, 120),
				provider: bounded(capability.provider, 120),
				detail: bounded(capability.detail, MAX_FIELD_CHARS),
				state,
				reason: null
			};
			return {
				...view,
				reason: laneReason(state, view)
			};
		}).sort((left, right) => left.lane.localeCompare(right.lane));
		const diagnosis = [];
		const reason = bounded(lusi.reason, 400);
		if (engineState === "live") {
			const ready = lanes.filter((lane) => lane.state === "ready").length;
			pushDiagnosis(diagnosis, `LUSI engine is live: ${ready}/${lanes.length} published lanes ready, ${lanes.length - ready} not ready.`);
		} else if (engineState === "not_running") pushDiagnosis(diagnosis, `LUSI engine is not running${reason === null ? "" : `: ${reason}`}. Every lane is unknown; a missing models.json is not evidence about the models themselves.`);
		else if (engineState === "unreachable") pushDiagnosis(diagnosis, `LUSI discovery is stale or unreachable${reason === null ? "" : `: ${reason}`}. Published lane readiness cannot be trusted until models/v1 answers again.`);
		else pushDiagnosis(diagnosis, `LUSI engine state "${engineState}" is not live${reason === null ? "" : `: ${reason}`}. Lane readiness is stale/unknown.`);
		if (reason !== null && engineState === "live") pushDiagnosis(diagnosis, `LUSI gateway reports: ${reason}`);
		if (lanes.length === 0) pushDiagnosis(diagnosis, engineState === "live" ? "LUSI is live but published no capability lane; every lane is absent/unknown and no model is assumed." : "LUSI published no capability lane; absence is unknown, not a healthy empty set.");
		const staleLanes = [];
		const unavailableUnknown = [];
		const notPublished = [];
		const unverified = [];
		const otherReasons = [];
		for (const lane of lanes) {
			if (lane.reason === null) continue;
			if (lane.state === "stale") staleLanes.push(lane.lane);
			else if (lane.state === "ready") unverified.push(lane.lane);
			else if (lane.state === "unavailable" && lane.detail === null) unavailableUnknown.push(lane.lane);
			else if (lane.state === "unknown" && lane.available === null) notPublished.push(lane.lane);
			else otherReasons.push(lane.reason);
		}
		const laneList = (names) => names.length <= 8 ? names.join(", ") : `${names.slice(0, 8).join(", ")} +${names.length - 8} more`;
		if (staleLanes.length > 0) pushDiagnosis(diagnosis, `stale while the engine is not live: ${laneList(staleLanes)} — published availability cannot be trusted.`);
		if (unavailableUnknown.length > 0) pushDiagnosis(diagnosis, `unavailable with no published detail: ${laneList(unavailableUnknown)} — cause unknown; no repair is inferred.`);
		if (notPublished.length > 0) pushDiagnosis(diagnosis, `availability not published: ${laneList(notPublished)} — state unknown, not healthy.`);
		if (unverified.length > 0) pushDiagnosis(diagnosis, `ready without a model identity: ${laneList(unverified)} — readiness unverified.`);
		for (const entry of otherReasons) pushDiagnosis(diagnosis, entry);
		if (engineState === "live" && lanes.length > 0) {
			const published = new Set(lanes.map((lane) => lane.lane));
			for (const expected of AIOPS_EXPECTED_LANES) if (!published.has(expected)) pushDiagnosis(diagnosis, `${expected}: lane absent from models/v1 capabilities; availability is unknown (not assumed healthy).`);
			for (const model of lusi.npuModels.slice(0, MAX_LANES)) if (!published.has(model.lane)) pushDiagnosis(diagnosis, `${model.lane}: NPU model entry is present but the lane is absent from capabilities; state is unknown.`);
			else if (model.available === false) pushDiagnosis(diagnosis, `${model.lane}: NPU model entry reports available=false${model.detail === null ? "" : ` (${bounded(model.detail, 160)})`}.`);
		}
		if (lusi.baseUrl !== null) pushDiagnosis(diagnosis, `LUSI loopback endpoint ${lusi.baseUrl} (${lusi.protocol ?? "protocol not reported"}${lusi.apiVersion === null ? "" : `, API ${lusi.apiVersion}`}${lusi.port === null ? "" : `, port ${lusi.port}`}).`);
		if (lusi.laneErrors !== null) for (const [laneName, err] of Object.entries(lusi.laneErrors)) pushDiagnosis(diagnosis, `${laneName}: lane error ${bounded(err, 160) ?? err}.`);
		const orchestrator = lusi.orchestrator ?? null;
		const orchestratorFindings = [];
		if (orchestrator !== null) {
			for (const dev of orchestrator.physicalDevices) {
				const statusUpper = dev.status.toUpperCase();
				if (statusUpper === "QUARANTINED" || statusUpper === "UNAVAILABLE") {
					const msg = `Device ${dev.name} (${dev.id}) is ${statusUpper}; Kelvin excludes it from active placement.`;
					pushDiagnosis(orchestratorFindings, msg);
					pushDiagnosis(diagnosis, msg);
				} else if (dev.vramUsedBytes !== null && dev.vramBudgetBytes !== null && dev.vramBudgetBytes > 0 && dev.vramUsedBytes / dev.vramBudgetBytes >= .9) {
					const pct = Math.round(dev.vramUsedBytes / dev.vramBudgetBytes * 100);
					const msg = `VRAM pressure on ${dev.name} (${pct}% used); large model loads risk WDDM/shared-RAM spill.`;
					pushDiagnosis(orchestratorFindings, msg);
					pushDiagnosis(diagnosis, msg);
				}
			}
			for (const lane of orchestrator.priorityLanes) {
				const quarantinedSteps = lane.steps.filter((s) => s.status.toLowerCase() === "quarantined");
				const unavailableHighPriority = lane.steps.filter((s) => s.status.toLowerCase() === "unavailable" && (lane.activeStep === null || s.index < lane.activeStep));
				if (quarantinedSteps.length > 0) {
					const first = quarantinedSteps[0];
					const msg = `Placement fallback on ${lane.workload}: step #${first.index} (${first.device ?? first.deviceClass ?? "device"}) quarantined${first.reason ? ` (${first.reason})` : ""}; active=${lane.activeDevice ?? "standby"}.`;
					pushDiagnosis(orchestratorFindings, msg);
					pushDiagnosis(diagnosis, msg);
				} else if (unavailableHighPriority.length > 0) {
					const first = unavailableHighPriority[0];
					const msg = `Placement fallback on ${lane.workload}: preferred ${first.provider ?? first.deviceClass ?? "device"} unavailable${first.reason ? ` (${first.reason})` : ""}; placed on ${lane.activeDevice ?? "standby"} (${lane.activeProvider ?? lane.activeBackend ?? "unknown"}).`;
					pushDiagnosis(orchestratorFindings, msg);
					pushDiagnosis(diagnosis, msg);
				}
			}
			for (const model of orchestrator.loadedModels) {
				const matchedLane = model.workload ? orchestrator.priorityLanes.find((l) => l.workload === model.workload) : void 0;
				const rawResUpper = model.residency.toUpperCase();
				const confirmedExecution = model.executionMeasured === true || rawResUpper === "ACTIVE" || rawResUpper === "WARM_READY" || model.p50LatencyMs !== null;
				const devLookupId = model.actualPhysicalDevice ?? (confirmedExecution ? model.deviceId : null);
				const matchedDev = devLookupId ? orchestrator.physicalDevices.find((d) => d.id === devLookupId) : void 0;
				const reqPlacement = model.requestedPlacement ?? matchedLane?.requestedPlacement ?? matchedLane?.defaultPlacement ?? "Elastic";
				const actBackend = model.actualBackend ?? (confirmedExecution ? (model.provider ?? matchedLane?.activeBackend ?? matchedLane?.activeProvider ?? model.runtime) : null) ?? "unmeasured";
				const actDevice = model.actualPhysicalDevice ?? (confirmedExecution ? (model.deviceId ?? matchedLane?.activeDevice) : null) ?? "unmeasured";
				const execLower = (model.executionState ?? "").toLowerCase();
				const effectiveResidency = matchedDev?.status.toUpperCase() === "QUARANTINED" ? "QUARANTINED" : execLower === "draining" || rawResUpper === "DRAINING" ? "Draining" : rawResUpper;
				if (effectiveResidency === "ABSENT" || effectiveResidency === "HOST_CACHED") {
					const msg = `Residency ${model.id}: ${effectiveResidency} on ${actDevice}${model.migrationMode ? ` (${model.migrationMode})` : ""} [requestedPlacement=${reqPlacement}, actualBackend=${actBackend}, actualPhysicalDevice=${actDevice}]; first call incurs load latency.`;
					pushDiagnosis(orchestratorFindings, msg);
					pushDiagnosis(diagnosis, msg);
				} else if (effectiveResidency === "Draining" || effectiveResidency === "QUARANTINED") {
					const msg = `Residency ${model.id}: ${effectiveResidency} on ${actDevice} [requestedPlacement=${reqPlacement}, actualBackend=${actBackend}, actualPhysicalDevice=${actDevice}]; workload migration/quarantine active.`;
					pushDiagnosis(orchestratorFindings, msg);
					pushDiagnosis(diagnosis, msg);
				} else pushDiagnosis(orchestratorFindings, `Placement ${model.id}: residency=${effectiveResidency}, requestedPlacement=${reqPlacement}, actualBackend=${actBackend}, actualPhysicalDevice=${actDevice}${model.migrationMode ? `, migration=${model.migrationMode}` : ""}.`);
				if (model.rtf !== null && model.rtf > 1) {
					const msg = `Real-time factor warning on ${model.id}: RTF=${model.rtf.toFixed(2)} (>1.0) on ${model.provider ?? model.deviceClass ?? "active target"}.`;
					pushDiagnosis(orchestratorFindings, msg);
					pushDiagnosis(diagnosis, msg);
				}
			}
			const activeBrowsers = orchestrator.browserEndpoints.filter((ep) => ep.webgpuActive === true);
			if (activeBrowsers.length > 0) {
				const gpuDevices = orchestrator.physicalDevices.filter((d) => d.class.toLowerCase() === "dgpu" || d.class.toLowerCase() === "igpu");
				const gpuModels = orchestrator.loadedModels.filter((m) => {
					const cls = (m.deviceClass ?? "").toLowerCase();
					const prov = (m.provider ?? "").toLowerCase();
					return cls === "dgpu" || cls === "igpu" || prov.includes("cuda") || prov.includes("vulkan");
				});
				for (const ep of activeBrowsers) {
					const epAdapter = (ep.adapterName ?? "").toLowerCase();
					const matchingDev = gpuDevices.find((d) => {
						const dName = d.name.toLowerCase();
						return epAdapter.length > 0 && (dName.includes(epAdapter) || epAdapter.includes(dName));
					});
					if (matchingDev !== void 0 || gpuModels.length > 0) {
						const targetDesc = matchingDev?.name ?? ep.adapterName ?? ep.adapterLuid ?? "shared GPU";
						const modelList = gpuModels.map((m) => m.name || m.id).slice(0, 3).join(", ");
						const msg = `WDDM contention risk: ${ep.client} WebGPU is active on ${targetDesc}${modelList ? ` alongside native GPU model(s) [${modelList}]` : ""}; Kelvin coordinates priority/preemption.`;
						pushDiagnosis(orchestratorFindings, msg);
						pushDiagnosis(diagnosis, msg);
					}
				}
			}
		}
		return {
			present: true,
			state: engineState,
			protocol: bounded(lusi.protocol, 60),
			version: bounded(lusi.version, 80),
			port: lusi.port,
			apiVersion: bounded(lusi.apiVersion, 40),
			instanceId: bounded(lusi.instanceId, 80),
			pid: lusi.pid,
			contractHash: bounded(lusi.contractHash, 64),
			baseUrl: lusi.baseUrl,
			modelsUrl: lusi.modelsUrl,
			apis: lusi.apis,
			ollamaCompat: lusi.ollamaCompat,
			sampledAt: lusi.sampledAt,
			discoveryPath: bounded(lusi.discoveryPath, 260),
			reason,
			lanes,
			nonReady: lanes.filter((lane) => lane.state !== "ready").length,
			orchestrator,
			orchestratorFindings,
			diagnosis: diagnosis.slice(0, MAX_DIAGNOSIS)
		};
	}
	/** Small, secret-free context; raw telemetry records and tokens never enter it. */
	function buildAiopsContext(view) {
		const lanes = {};
		for (const lane of view.lanes.slice(0, MAX_LANES)) lanes[lane.lane] = {
			available: lane.available,
			model: lane.model,
			device: lane.device,
			backend: lane.backend ?? lane.provider,
			detail: lane.detail
		};
		return {
			schema: "nai.lusi.aiops.context.v1",
			product: "lusi",
			version: view.version,
			state: view.state,
			lanes,
			discoveryPath: view.discoveryPath,
			sampledAt: view.sampledAt,
			diagnosis: view.diagnosis.slice(0, MAX_DIAGNOSIS).map((entry) => bounded(entry, MAX_DIAGNOSIS_CHARS)).filter((entry) => entry !== null)
		};
	}
	var INTENT_INSTRUCTIONS = {
		diagnose: "Diagnose the LUSI models/v1 gateway using only the attached nai.lusi.aiops.context.v1 facts. Do not invent lanes, models, devices, versions or timestamps. For every lane marked unavailable, stale or unknown give one observed fact and the most likely root cause. Explain TTS_RUNTIME_MISSING, missing model/config, stale discovery and absent/unknown lanes explicitly. Separate observation from hypothesis and say when evidence is insufficient. Do not execute repairs, install packages or request secrets.",
		plan: "Produce a bounded repair plan for the non-ready LUSI lanes using only the attached nai.lusi.aiops.context.v1 facts. Keep the plan ordered and minimal. For each step state: target lane, precondition, exact verification command or observable, expected evidence, rollback, and whether it needs a model download, pip/venv change, config edit or native engine approval. Preserve loopback-only and no-silent-cloud rules. Do not execute anything; the Lattice dashboard cannot run shell, pip or config mutations.",
		apply: "Apply only the approved repair for the non-ready LUSI lanes through the N-Pilot host execution boundary, using only the attached nai.lusi.aiops.context.v1 facts. Before each mutation state the exact target and request operator approval; never edit config, install packages or run shell from the Lattice dashboard. Verify each step with the lane observable or /v1/models, stop on the first failure, and return an executionId with per-step evidence. If approval or capability is missing, return unavailable instead of claiming success."
	};
	/** Bounded by construction; the cap is enforced again defensively. */
	function buildAiopsPrompt(intent, view) {
		const lanes = view.lanes.length === 0 ? "none published" : view.lanes.map((lane) => `${lane.lane}=${lane.state}`).join(", ");
		const nonReady = view.lanes.filter((lane) => lane.state !== "ready").map((lane) => lane.lane);
		const apis = view.apis.length === 0 ? "not reported" : view.apis.slice(0, 8).map((api) => `${api.method} ${api.path}`).join(", ");
		const summary = [
			"Observed:",
			`product=lusi; engine=${view.state};`,
			`version=${view.version ?? "not reported"};`,
			`endpoint=${view.baseUrl ?? "not reported"};`,
			`port=${view.port ?? "not reported"};`,
			`apiVersion=${view.apiVersion ?? "not reported"};`,
			`apis=[${apis}];`,
			`lanes=[${lanes}];`,
			`nonReady=[${nonReady.length === 0 ? "none" : nonReady.join(", ")}];`,
			`discovery=${view.discoveryPath ?? "not reported"}.`
		].join(" ");
		const prompt = `${INTENT_INSTRUCTIONS[intent]}\n\n${summary}`;
		return prompt.length <= 2e3 ? prompt : prompt.slice(0, NPILOT_AIOPS_PROMPT_LIMIT);
	}
	// packages/lattice-dashboard/src/ui/format.ts
	var pad2 = (value) => String(value).padStart(2, "0");
	/** Local date and time for historical anchors (since filters, host uptime). */
	function formatDateTime(timestampMs) {
		if (timestampMs === null || timestampMs <= 0) return "—";
		const date = new Date(timestampMs);
		return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
	}
	// scripts/lusi-aiops/app.ts
	/**
	* LUSI AIOps extension renderer.
	*
	* The package is a self-contained extension: it owns presentation and the
	* bounded request preparation, while the shell owns host metrics and the
	* injected N-Pilot bridge. The pure view model is reused from the dashboard
	* source at build time, so lane classification and prompt bounds cannot drift.
	*/
	function byId(id) {
		const element = document.getElementById(id);
		if (element === null) throw new Error(`missing element #${id}`);
		return element;
	}
	var els = {
		stateChip: byId("state-chip"),
		bridgeChip: byId("bridge-chip"),
		fetchNote: byId("fetch-note"),
		refresh: byId("refresh"),
		stateUnsupported: byId("state-unsupported"),
		stateError: byId("state-error"),
		stateErrorText: byId("state-error-text"),
		retry: byId("retry"),
		stateLoading: byId("state-loading"),
		stateLoadingText: byId("state-loading-text"),
		content: byId("content"),
		engineProtocol: byId("engine-protocol"),
		engineSample: byId("engine-sample"),
		factState: byId("fact-state"),
		factVersion: byId("fact-version"),
		factSample: byId("fact-sample"),
		factEndpoint: byId("fact-endpoint"),
		factPort: byId("fact-port"),
		factApiVersion: byId("fact-api-version"),
		factInstance: byId("fact-instance"),
		factPid: byId("fact-pid"),
		factApisRow: byId("fact-apis-row"),
		factApis: byId("fact-apis"),
		factOllamaRow: byId("fact-ollama-row"),
		factOllama: byId("fact-ollama"),
		factPath: byId("fact-path"),
		factReasonRow: byId("fact-reason-row"),
		factReason: byId("fact-reason"),
		engineGap: byId("engine-gap"),
		lanesMeta: byId("lanes-meta"),
		lanesEmpty: byId("lanes-empty"),
		laneTableWrap: byId("lane-table-wrap"),
		laneBody: byId("lane-body"),
		diagnosisList: byId("diagnosis-list"),
		orchestratorBlock: document.getElementById("orchestrator-block"),
		orchMeta: document.getElementById("orch-meta"),
		orchFindingsList: document.getElementById("orch-findings-list"),
		actionDiagnose: byId("action-diagnose"),
		actionPlan: byId("action-plan"),
		actionApply: byId("action-apply"),
		busyNote: byId("busy-note"),
		applyHint: byId("apply-hint"),
		bridgeNote: byId("bridge-note"),
		bridgeNoteOn: byId("bridge-note-on"),
		bridgeNoteOff: byId("bridge-note-off"),
		statusAlert: byId("status-alert"),
		copyError: byId("copy-error"),
		prepared: byId("prepared"),
		preparedEyebrow: byId("prepared-eyebrow"),
		preparedMeta: byId("prepared-meta"),
		promptText: byId("prompt-text"),
		copyPrompt: byId("copy-prompt"),
		copyRequest: byId("copy-request"),
		contextJson: byId("context-json")
	};
	var nai = null;
	var declaredCapabilities = [];
	var metrics = null;
	var view = buildAiopsView(null);
	var error = null;
	var stale = false;
	var loading = true;
	var unsupported = false;
	var fetchedAt = null;
	var aiopsStatus = {
		available: false,
		detail: "N-Pilot bridge status has not been read yet"
	};
	var status = null;
	var copyError = null;
	var prepared = null;
	var busy = null;
	var telemetryLeaseSummary = [];
	function messageOf(caught) {
		return caught instanceof Error ? caught.message : String(caught);
	}
	function errorCode(caught) {
		if (caught === null || typeof caught !== "object") return null;
		const code = caught.code;
		return typeof code === "string" ? code : null;
	}
	function byteLength(value) {
		return typeof TextEncoder === "undefined" ? value.length : new TextEncoder().encode(value).length;
	}
	function bridgeReady() {
		return aiopsStatus.available && declaredCapabilities.includes("aiops.request");
	}
	function bridgeLabel() {
		if (!aiopsStatus.available) return "NOT PRESENT";
		if (!declaredCapabilities.includes("aiops.request")) return "CAPABILITY MISSING";
		return "CONNECTED · v1";
	}
	function canApply() {
		if (metrics === null) return false;
		if (!view.present) return true;
		if (view.state !== "live") return true;
		return view.nonReady > 0;
	}
	function applyHint() {
		if (metrics === null) return "waiting for host metrics";
		if (!view.present) return "engine absent · start/diagnose target";
		if (view.state !== "live") return `engine state "${view.state}" · repair target`;
		const count = view.nonReady;
		if (count === 0) return "all published lanes ready · nothing to repair";
		return `${count} lane${count === 1 ? "" : "s"} not ready`;
	}
	function showPanelState(kind) {
		els.stateUnsupported.hidden = kind !== "unsupported";
		els.stateError.hidden = kind !== "error";
		els.stateLoading.hidden = kind !== "loading";
		els.content.hidden = kind !== "content";
	}
	function renderToolbar() {
		const fetchedLabel = formatDateTime(fetchedAt);
		els.stateChip.textContent = view.state;
		els.stateChip.className = `state-chip state-chip--${view.state}`;
		els.stateChip.title = view.reason ?? "";
		els.bridgeChip.textContent = bridgeLabel();
		els.bridgeChip.className = `bridge-chip${bridgeReady() ? " bridge-chip--on" : ""}`;
		if (stale) {
			els.fetchNote.textContent = `host metrics stale · ${fetchedLabel}`;
			els.fetchNote.className = "tone--warn";
			els.fetchNote.title = "";
		} else if (error !== null) {
			els.fetchNote.textContent = "host metrics error";
			els.fetchNote.className = "tone--bad";
			els.fetchNote.title = error;
		} else {
			els.fetchNote.textContent = `fetched ${fetchedLabel}`;
			els.fetchNote.className = "panel-meta";
			els.fetchNote.title = "";
		}
		els.refresh.disabled = loading;
	}
	function renderEngine() {
		const sampleLabel = formatDateTime(view.sampledAt);
		els.engineProtocol.textContent = view.protocol ?? "protocol not reported";
		els.engineSample.textContent = `sample ${sampleLabel}`;
		els.factState.textContent = view.state;
		els.factState.className = view.state === "live" ? "tone--ok" : "tone--warn";
		els.factVersion.textContent = view.version ?? "not reported";
		els.factSample.textContent = sampleLabel;
		els.factEndpoint.textContent = view.baseUrl ?? "not reported";
		els.factEndpoint.title = view.baseUrl ?? "";
		els.factPort.textContent = view.port === null ? "not reported" : String(view.port);
		els.factApiVersion.textContent = view.apiVersion ?? "not reported";
		els.factInstance.textContent = view.instanceId ?? "—";
		els.factPid.textContent = view.pid === null ? "" : ` · ${view.pid}`;
		els.factApisRow.hidden = view.apis.length === 0;
		els.factApis.replaceChildren();
		for (const api of view.apis) {
			const item = document.createElement("span");
			item.className = "api-item";
			const code = document.createElement("code");
			code.textContent = `${api.method} ${api.path}`;
			item.append(code);
			if (api.description !== null) {
				const description = document.createElement("span");
				description.className = "panel-meta";
				description.textContent = api.description;
				item.append(description);
			}
			els.factApis.append(item);
		}
		els.factOllamaRow.hidden = view.ollamaCompat === null;
		if (view.ollamaCompat !== null) els.factOllama.textContent = `${view.ollamaCompat.baseUrl ?? "not reported"}${view.ollamaCompat.model === null ? "" : ` · ${view.ollamaCompat.model}`}`;
		els.factPath.textContent = view.discoveryPath ?? "not reported";
		els.factPath.title = view.discoveryPath ?? "";
		els.factReasonRow.hidden = view.reason === null;
		els.factReason.textContent = view.reason ?? "";
		els.engineGap.hidden = view.present;
	}
	function cell(text, className) {
		const element = document.createElement("td");
		if (className !== void 0) element.className = className;
		element.textContent = text ?? "—";
		return element;
	}
	function laneDetailText(lane) {
		if (lane.detail !== null) return lane.detail;
		if (lane.state === "unavailable") return "cause not published";
		if (lane.state === "unknown") return "availability not published";
		if (lane.state === "ready" && lane.model === null) return "model identity not reported";
		if (lane.state === "stale") return "engine is not live";
		return "—";
	}
	function renderLanes() {
		els.lanesMeta.textContent = `${view.lanes.length} published · ${view.nonReady} not ready`;
		els.lanesEmpty.hidden = view.lanes.length > 0;
		els.laneTableWrap.hidden = view.lanes.length === 0;
		els.laneBody.replaceChildren();
		for (const lane of view.lanes) {
			const row = document.createElement("tr");
			row.className = `lane-row lane-row--${lane.state}`;
			const name = document.createElement("th");
			name.scope = "row";
			name.className = "lane-name";
			name.textContent = lane.lane;
			const state = document.createElement("td");
			const stateChip = document.createElement("span");
			stateChip.className = `lane-state lane-state--${lane.state}`;
			stateChip.textContent = lane.state;
			state.append(stateChip);
			const detail = document.createElement("td");
			detail.className = "lane-detail";
			detail.title = lane.reason ?? "";
			const detailText = document.createElement("span");
			detailText.className = "wrap";
			detailText.textContent = laneDetailText(lane);
			detail.append(detailText);
			row.append(name, state, cell(lane.model, "mono wrap"), cell(lane.device, "mono"), cell(lane.backend ?? lane.provider, "mono wrap"), detail);
			els.laneBody.append(row);
		}
	}
	function renderDiagnosis() {
		els.diagnosisList.replaceChildren();
		for (const entry of view.diagnosis) {
			const item = document.createElement("li");
			item.textContent = entry;
			els.diagnosisList.append(item);
		}
		if (els.orchestratorBlock && els.orchFindingsList) {
			const hasOrch = view.orchestrator !== null || telemetryLeaseSummary.length > 0;
			els.orchestratorBlock.hidden = !hasOrch;
			if (hasOrch) {
				if (els.orchMeta) {
					const orch = view.orchestrator;
					els.orchMeta.textContent = orch ? `${orch.physicalDevices.length} devices · ${orch.priorityLanes.length} lanes · ${orch.loadedModels.length} models · ${orch.browserEndpoints.length} browser endpoints` : "telemetry lease correlation";
				}
				els.orchFindingsList.replaceChildren();
				const entries = [...view.orchestratorFindings, ...telemetryLeaseSummary];
				if (entries.length === 0 && view.orchestrator) {
					const item = document.createElement("li");
					item.textContent = "No orchestrator placement fallbacks, residency gaps, or WDDM GPU contention detected.";
					els.orchFindingsList.append(item);
				} else for (const entry of entries) {
					const item = document.createElement("li");
					item.textContent = entry;
					els.orchFindingsList.append(item);
				}
			}
		}
	}
	function renderActions() {
		const canPrepare = metrics !== null;
		els.actionDiagnose.disabled = busy !== null || !canPrepare;
		els.actionPlan.disabled = busy !== null || !canPrepare;
		els.actionApply.disabled = busy !== null || !canPrepare || !canApply();
		els.actionApply.title = applyHint();
		els.busyNote.hidden = busy === null;
		els.busyNote.textContent = busy === null ? "" : `REQUESTING ${busy.toUpperCase()}…`;
		els.applyHint.hidden = busy !== null || canApply();
		els.applyHint.textContent = applyHint();
		const ready = bridgeReady();
		els.bridgeNote.className = `bridge-note${ready ? "" : " bridge-note--off"}`;
		els.bridgeNoteOn.hidden = !ready;
		els.bridgeNoteOff.hidden = ready;
	}
	function renderPrepared() {
		els.prepared.hidden = prepared === null;
		if (prepared === null) return;
		els.preparedEyebrow.textContent = `PREPARED · ${prepared.intent.toUpperCase()}`;
		els.preparedMeta.textContent = `${Object.keys(prepared.context.lanes).length} lanes · ${prepared.context.diagnosis.length} diagnosis entries · ${prepared.context.schema}`;
		els.promptText.value = prepared.prompt;
		els.contextJson.textContent = JSON.stringify(prepared.context, null, 2);
	}
	function renderStatus() {
		els.statusAlert.hidden = status === null;
		if (status !== null) {
			els.statusAlert.className = `alert alert--${status.tone}`;
			els.statusAlert.textContent = status.text;
			els.statusAlert.setAttribute("role", status.tone === "error" ? "alert" : "status");
		}
		els.copyError.hidden = copyError === null;
		els.copyError.textContent = copyError ?? "";
	}
	function render() {
		view = buildAiopsView(metrics?.lusi ?? null);
		renderToolbar();
		if (unsupported) showPanelState("unsupported");
		else if (metrics === null && error !== null) {
			els.stateErrorText.textContent = error;
			showPanelState("error");
		} else if (metrics === null) {
			els.stateLoadingText.textContent = loading ? "Loading LUSI operational state…" : "LUSI operational state is unavailable.";
			showPanelState("loading");
		} else {
			showPanelState("content");
			renderEngine();
			renderLanes();
			renderDiagnosis();
			renderActions();
			renderPrepared();
			renderStatus();
		}
	}
	async function refresh() {
		if (nai === null) return;
		loading = true;
		error = null;
		render();
		try {
			if (typeof nai.hostMetrics !== "function") throw new Error("host metrics method is missing from the extension SDK");
			const result = await nai.hostMetrics();
			metrics = result.metrics;
			fetchedAt = result.fetchedAt;
			stale = false;
			unsupported = false;
			error = null;
			telemetryLeaseSummary = [];
			if (declaredCapabilities.includes("telemetry.read") && typeof nai.request === "function") try {
				const untilMs = Date.now();
				const sinceMs = untilMs - 9e5;
				const tel = await nai.request("telemetry.query", {
					sinceMs,
					untilMs,
					filter: { q: "lease." },
					limit: 40
				}, { timeoutMs: 8e3 });
				const recs = Array.isArray(tel?.records) ? tel.records : [];
				let acquired = 0;
				let released = 0;
				let latestModel = null;
				for (const rec of recs) {
					const payload = typeof rec["payload"] === "string" ? (() => {
						try {
							return JSON.parse(rec["payload"]);
						} catch {
							return null;
						}
					})() : rec["payload"] ?? null;
					if (!payload || payload["source"] !== "lusi") continue;
					const ev = payload["event"];
					if (!ev) continue;
					const evType = String(ev["eventType"] ?? ev["event_type"] ?? "");
					if (evType === "lease.acquire") acquired += 1;
					else if (evType === "lease.release") released += 1;
					const modelId = ev["modelId"] ?? ev["model_id"];
					if (typeof modelId === "string" && modelId.length > 0) latestModel = modelId;
				}
				if (acquired > 0 || released > 0) telemetryLeaseSummary = [`Telemetry leases (15m): ${acquired} acquired, ${released} released${latestModel ? ` (latest: ${latestModel})` : ""}.`];
			} catch {}
		} catch (caught) {
			if (errorCode(caught) === "unsupported") {
				unsupported = true;
				metrics = null;
				fetchedAt = null;
				stale = false;
				error = null;
			} else if (metrics !== null) {
				stale = true;
				error = messageOf(caught);
			} else error = messageOf(caught);
		} finally {
			loading = false;
			render();
			reportExtensionState();
		}
	}
	function reportExtensionState() {
		if (nai === null) return;
		if (error !== null || unsupported) nai.reportState("degraded", error ?? "host metrics endpoint is not wired");
		else nai.reportState("ready");
	}
	async function loadBridgeStatus() {
		if (nai === null || nai.aiops === void 0) {
			aiopsStatus = {
				available: false,
				detail: "AIOps API is missing from the extension SDK"
			};
			return;
		}
		try {
			aiopsStatus = await nai.aiops.status();
		} catch (caught) {
			aiopsStatus = {
				available: false,
				detail: messageOf(caught)
			};
		}
		render();
	}
	async function run(intent) {
		status = null;
		copyError = null;
		if (metrics === null) {
			status = {
				tone: "warn",
				text: "Host metrics are not loaded; no AIOps context was prepared."
			};
			render();
			return;
		}
		const context = buildAiopsContext(view);
		if (byteLength(JSON.stringify(context)) > 12288) {
			status = {
				tone: "error",
				text: `AIOps context exceeds the ${NPILOT_AIOPS_CONTEXT_BYTES}-byte bound; nothing was sent.`
			};
			render();
			return;
		}
		const request = {
			schema: "nai.npilot.aiops.v1",
			product: "lusi",
			skill: "lusi-aiops",
			intent,
			prompt: buildAiopsPrompt(intent, view),
			context
		};
		prepared = request;
		if (!bridgeReady()) {
			status = {
				tone: "warn",
				text: aiopsStatus.available ? "The extension manifest does not declare aiops.request. The bounded request was prepared locally; nothing was sent or executed." : `${aiopsStatus.detail ?? "N-Pilot bridge is not available"}. The bounded request was prepared locally; nothing was sent or executed.`
			};
			render();
			return;
		}
		busy = intent;
		render();
		try {
			const result = await nai.aiops.request(request);
			if (result.status === "accepted") status = {
				tone: "ok",
				text: `N-Pilot accepted the ${intent} request${result.executionId === void 0 ? "" : ` · execution ${result.executionId}`}. Evidence must come from the host lane observation, not this acceptance.`
			};
			else status = {
				tone: "warn",
				text: `N-Pilot unavailable: ${result.detail ?? "no detail supplied"}. Nothing was executed from Lattice.`
			};
		} catch (caught) {
			status = {
				tone: "error",
				text: messageOf(caught)
			};
		} finally {
			busy = null;
			render();
		}
	}
	async function copyText(value, label) {
		copyError = null;
		try {
			if (typeof navigator === "undefined" || navigator.clipboard === void 0) throw new Error("clipboard API is unavailable");
			await navigator.clipboard.writeText(value);
			status = {
				tone: "ok",
				text: `${label} copied. No execution was performed.`
			};
		} catch (caught) {
			copyError = `${messageOf(caught)}; select the text and copy it manually.`;
		}
		render();
	}
	function onInit(info) {
		declaredCapabilities = Array.isArray(info.capabilities) ? [...info.capabilities] : [];
		(async () => {
			await loadBridgeStatus();
			await refresh();
		})();
	}
	function onDispose() {
		nai = null;
	}
	els.refresh.addEventListener("click", () => {
		refresh();
	});
	els.retry.addEventListener("click", () => {
		refresh();
	});
	els.actionDiagnose.addEventListener("click", () => {
		run("diagnose");
	});
	els.actionPlan.addEventListener("click", () => {
		run("plan");
	});
	els.actionApply.addEventListener("click", () => {
		run("apply");
	});
	els.copyPrompt.addEventListener("click", () => {
		if (prepared !== null) copyText(prepared.prompt, "Prompt");
	});
	els.copyRequest.addEventListener("click", () => {
		if (prepared !== null) copyText(JSON.stringify(prepared, null, 2), "Request JSON");
	});
	render();
	nai = NaiModule.create({
		onInit,
		onDispose
	});
})();
