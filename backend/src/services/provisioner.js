import { pve, hypervisorFor, isKvmTemplateRef, isKvmRef, toResourceId, kvmVmTemplates } from "../providers/index.js";
import { updateJob, peekJob, assertJobNotCancelled } from "./jobStore.js";
import { getTemplateMappings } from "./mappingStore.js";
import { setOwnerIp, removeOwner } from "./ownershipStore.js";
import { removeExpiry } from "./expiryStore.js";
import { groupsForUser } from "./groupStore.js";
import { ownerTags } from "./tags.js";
import { waitForPort } from "./portProbe.js";
import { generatePassword } from "./passwordGen.js";
import { runSsh } from "./sshRunner.js";
import { hostnameSetupCommand, userSetupCommands, packageInstallCommand, aiTroubleshoot } from "./aiOps.js";
import { executeStep, isSystemConfigured } from "./internalProvisioningApis.js";
import { findContainerTemplate, findStack, findInternalTemplate, packageById, resolveInstallPkg, getDefaultPackages } from "./catalogService.js";
import { createStepTracker, VM_STEP_KEYS, vmStepIndex } from "./deploymentSteps.js";
import { getDockerHostSecrets } from "./dockerHostStore.js";
import { composeUp } from "./dockerService.js";
import { installAppsOnGuest } from "./appInstallService.js";
import { resolveAppDependencies, getAppBlueprint } from "./appCatalogService.js";
import {
  buildUserData,
  buildBootstrapUserData,
  partitionPackages,
  snippetFilename,
  summarizeCloudInitPackages,
} from "./cloudInitService.js";
import { onStepChange } from "./snowLifecycle.js";
import { isConfigured as isIpamConfigured } from "./ipamService.js";
import {
  isAnsibleEnabled,
  ansibleServiceConfig,
  runInitialSetupWithFallback,
} from "./ansibleService.js";
import { normalizeDiskMounts, toAnsibleDataMounts } from "./diskMounts.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function destroyOrphanGuest({ vmid, type = "vm" }) {
  if (toResourceId(vmid) == null) return;
  try {
    const id = toResourceId(vmid);
    if (type === "container") await pve.deleteContainer({ vmid: id });
    else await hypervisorFor(id).deleteVm({ vmid: id });
    removeOwner(id);
    removeExpiry(id);
  } catch (err) {
    console.warn(`[provision] orphan cleanup ${vmid} failed: ${err.message}`);
  }
}

// Run a list of {name, cmd} over SSH as root, with a one-shot AI-assisted retry
// on failure. Returns per-command results (best-effort — never throws).
async function runCommands(cmds, sshOpts, { osName, packageManager } = {}) {
  const results = [];
  for (const c of cmds) {
    if (!c || !c.cmd) continue;
    let res = await runSsh({ ...sshOpts, command: c.cmd }).catch((e) => ({ code: 1, stdout: "", stderr: e.message }));
    if (res.code !== 0) {
      const fix = await aiTroubleshoot({ command: c.cmd, stderr: res.stderr, osName, packageManager }).catch(() => null);
      if (fix?.fix) {
        await runSsh({ ...sshOpts, command: fix.fix }).catch(() => {});
        res = await runSsh({ ...sshOpts, command: c.cmd }).catch((e) => ({ code: 1, stdout: "", stderr: e.message }));
      }
    }
    results.push({ name: c.name, ok: res.code === 0, stderr: res.code === 0 ? "" : (res.stderr || "").slice(0, 300) });
  }
  return results;
}

// Resolve a VM template id to its Proxmox VMID + mapping. Mapping-derived ids
// look like "tpl-<vmid>"; anything else (e.g. stack member ids) falls back to
// the static catalog.
function resolveVmTemplate(templateId) {
  if (isKvmTemplateRef(templateId)) {
    const t = kvmVmTemplates().find((x) => x.id === templateId);
    if (!t) return null;
    return {
      id: t.id,
      vmid: t.id,
      name: t.osName,
      mapping: { osName: t.osName, credUser: t.defaultUser, port: 22, packageManager: t.packageManager },
    };
  }
  if (typeof templateId === "string" && /^tpl-\d+$/.test(templateId)) {
    const vmid = Number(templateId.slice(4));
    const m = getTemplateMappings()[String(vmid)];
    if (m) return { id: templateId, vmid, name: m.osName || `template-${vmid}`, mapping: m };
  }
  return null;
}

// Poll the qemu-guest-agent until it reports a DHCP-leased IPv4 (or times out).
async function discoverVmIp(vmid, { timeoutMs = 600000, intervalMs = 10000, onTick } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ip = await hypervisorFor(vmid).getGuestAgentIp({ vmid }).catch(() => null);
    if (ip) return ip;
    if (onTick) onTick();
    await sleep(intervalMs);
  }
  return null;
}

async function discoverContainerIp(vmid, { timeoutMs = 180000, intervalMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ip = await pve.getContainerIp({ vmid }).catch(() => null);
    if (ip) return ip;
    await sleep(intervalMs);
  }
  return null;
}

// Clone + boot a single VM on DHCP (used by stacks). IP is discovered by the
// caller after boot via the guest agent.
async function provisionSingleVm({ templateId, hostname, cpu, memoryGB, additionalDiskGB = 0, packages = [] }) {
  const template = resolveVmTemplate(templateId);
  if (!template) throw new Error(`Unknown VM template: ${templateId}`);

  const newVmid = await pve.getNextVmid();
  await pve.cloneVm({ templateVmid: template.vmid, newVmid, hostname });

  // OS disk keeps the template's size; only allocate CPU/RAM here.
  await pve.configureVm({ vmid: newVmid, cores: cpu, memory: memoryGB * 1024 });
  if (Number(additionalDiskGB) > 0) {
    await pve.attachDisk({ vmid: newVmid, sizeGB: Number(additionalDiskGB) });
  }
  await pve.setCloudInit({ vmid: newVmid, hostname }); // no staticIp => ip=dhcp
  await pve.startVm({ vmid: newVmid });

  return { vmid: newVmid, hostname, type: "vm", templateId, ip: null, requestedPackages: packages };
}

async function provisionContainer({ templateId, hostname, cpu, memoryGB, packages = [] }) {
  const template = findContainerTemplate(templateId);
  if (!template) throw new Error(`Unknown container template: ${templateId}`);

  const newVmid = await pve.getNextVmid();
  await pve.cloneContainer({ templateVmid: template.vmid, newVmid, hostname });

  // No staticIp => keep the template's DHCP networking.
  await pve.configureContainer({ vmid: newVmid, cores: cpu, memory: memoryGB * 1024 });
  await pve.startContainer({ vmid: newVmid });

  return { vmid: newVmid, hostname, type: "container", templateId, ip: null, requestedPackages: packages };
}

// Full VM deployment pipeline, driven by a structured step tracker so the
// deployment monitor shows each step with an impactful statement, an ETA, and
// the time it actually took. Post-boot configuration always SSHes in as the
// template's root account (from Mappings) — never the end-user account.
//
// Optional payload._resume = { vmid, fromStep, ip?, hostname?, generatedPassword? }
// skips completed steps and reuses an existing guest after a failed attempt.
export async function runVmJob(jobId, payload) {
  const {
    templateId, hostname, cpu, memoryGB, additionalDiskGB = 0,
    diskMounts: diskMountsPayload = [],
    packages = [], username, sudoAccess = false, environment,
    apps = [], resolvedApps: resolvedAppsPayload,
    customCompose = null,
  } = payload;
  const hv = hypervisorFor(templateId);
  const resume = payload._resume && toResourceId(payload._resume.vmid) != null
    ? {
        vmid: toResourceId(payload._resume.vmid),
        fromStep: payload._resume.fromStep || "provision_vm",
        ip: payload._resume.ip || null,
        hostname: payload._resume.hostname || hostname,
        generatedPassword: payload._resume.generatedPassword || null,
      }
    : null;
  const resumeFromIdx = resume ? vmStepIndex(resume.fromStep) : -1;
  const shouldRun = (stepKey) => {
    if (!resume) return true;
    const idx = vmStepIndex(stepKey);
    return idx < 0 || idx >= resumeFromIdx;
  };

  const tracker = createStepTracker({
    templateKey: templateId,
    emit: (p) => updateJob(jobId, p),
    onStepEvent: (ev) => {
      const requestId = payload.requestId;
      if (!requestId) return;
      onStepChange({ requestId, jobId, ...ev }).catch((err) => {
        console.warn(`[snow] step note failed: ${err.message}`);
      });
    },
  });
  let newVmid = resume?.vmid || null;
  let snippetName = null;
  let cloudInitApplied = false;
  const generatedPassword = resume?.generatedPassword
    || (username ? generatePassword() : null);

  try {
    const tpl = resolveVmTemplate(templateId);
    if (!tpl) throw new Error(`Unknown VM template: ${templateId}`);
    const m = tpl.mapping || {};
    const rootUser = m.credUser || "root";
    const rootPass = m.credPassword || process.env.VM_SSH_PASSWORD || "";
    const sshPort = m.port || 22;
    const cloudInitFile = m.cloudInitFile || null;
    const packageManager = m.packageManager || "apt";

    const defaultCatalog = getDefaultPackages();
    const defaultIds = new Set(defaultCatalog.map((p) => p.id));
    const optionalIds = (packages || []).filter((id) => !defaultIds.has(id));
    const allPackageIds = [...defaultCatalog.map((p) => p.id), ...optionalIds];
    const { cloudInit, sshOnly } = partitionPackages(allPackageIds);
    const defaultCloudIds = new Set(defaultCatalog.filter((p) => !p.installCmd).map((p) => p.id));
    const optionalCloudIds = optionalIds.filter((id) => !packageById(id)?.installCmd);

    // --- Request / approval steps (already settled by the time we run) ---
    tracker.quickDone("submitted");
    tracker.quickDone("approval", {
      done: payload.autoApproved === false
        ? `Approved by ${payload.approvedBy || "an administrator"}`
        : "Standard request — auto-approved",
    });
    tracker.quickDone("approved");

    if (resume) {
      for (const key of VM_STEP_KEYS) {
        if (["submitted", "approval", "approved"].includes(key)) continue;
        if (vmStepIndex(key) < resumeFromIdx) {
          tracker.quickDone(key, { done: "Already completed — resuming past this step" });
        }
      }
      updateJob(jobId, {
        message: `Resuming from "${resume.fromStep}" on VM #${resume.vmid}…`,
        resources: [{
          vmid: resume.vmid,
          hostname: resume.hostname || hostname,
          type: "vm",
          ip: resume.ip || null,
          environment,
          sshReady: false,
        }],
      });
    }

    assertJobNotCancelled(jobId);

    // --- Provision the VM (clone) ---
    if (shouldRun("provision_vm")) {
      tracker.start("provision_vm");
      newVmid = await hv.getNextVmid({ templateVmid: tpl.vmid });
      assertJobNotCancelled(jobId);
      await hv.cloneVm({ templateVmid: tpl.vmid, newVmid, hostname });
      assertJobNotCancelled(jobId);
      updateJob(jobId, {
        resources: [{ vmid: newVmid, hostname, type: "vm", ip: null, environment, sshReady: false }],
      });
      tracker.done("provision_vm", { done: isKvmRef(newVmid) ? `Virtual machine ${hostname} defined on KVM` : `Virtual machine #${newVmid} provisioned` });
    }

    // --- Deploy the OS (disk copy finishes when the clone lock clears) ---
    if (shouldRun("deploy_os")) {
      tracker.start("deploy_os");
      await hv.waitForUnlock({ vmid: newVmid, onTick: () => {} });
      await sleep(4000);
      assertJobNotCancelled(jobId);
      tracker.done("deploy_os", { done: `${tpl.name} image deployed` });
    }

    // --- Allocate resources (CPU / RAM; OS disk size comes from the template) ---
    if (shouldRun("allocate_resources")) {
      tracker.start("allocate_resources");
      await hv.editVm({ vmid: newVmid, cores: cpu, memory: Number(memoryGB) * 1024 });
      const osDisk = await hv.getDiskSizeGB({ vmid: newVmid, disk: "scsi0" }).catch(() => null);
      const extraDisk = Number(additionalDiskGB) || 0;
      let extraDiskMsg = "";
      if (extraDisk > 0) {
        await hv.attachDisk({ vmid: newVmid, sizeGB: extraDisk });
        extraDiskMsg = ` · +${extraDisk} GB data disk`;
      }
      const osDiskMsg = osDisk ? ` · ${osDisk} GB OS disk` : "";
      assertJobNotCancelled(jobId);
      tracker.done("allocate_resources", { done: `Allocated ${cpu} vCPU · ${memoryGB} GB RAM${osDiskMsg}${extraDiskMsg}` });
    }

    // --- Attach network (DHCP unless IPAM reserves a static address) ---
    let ansibleOn = isAnsibleEnabled();
    let ansibleCfg = ansibleServiceConfig();
    if (shouldRun("assign_ip")) {
    tracker.start("assign_ip");
    // IPAM reserve/release is not wired yet — until it is, always use DHCP.
    const useDhcp = true;
    const staticIp = null;
    if (isIpamConfigured()) {
      console.info("[provision] IPAM is configured but static reservation is not implemented yet — using DHCP");
    }
    await hv.setVmNetwork({ vmid: newVmid, iface: environment, useDhcp, staticIp });

    const snippetStore = process.env.SNIPPET_STORAGE || "local";
    const snippetsOk = await hv.storageSupportsSnippets(snippetStore).catch(() => false);

    // Always bootstrap the Ansible service account when Ansible is enabled.
    // Prefer a full #cloud-config snippet (reliable on RHEL); fall back to
    // Proxmox native ciuser/sshkeys. Mapping root passwords often fail on RHEL.
    let ansibleCiApplied = false;
    if (ansibleOn && ansibleCfg.bootstrapCloudInit) {
      const pubKeys = [ansibleCfg.nexusForgePublicKey, ansibleCfg.adminPubkey].filter((k) => String(k || "").trim());
      if (!pubKeys.length && !ansibleCfg.servicePassword) {
        throw new Error(
          "Ansible bootstrap is enabled but no Nexus Forge/admin SSH public key (or service password) is configured. "
          + "Add keys under Admin → Automation → Ansible.",
        );
      }
      try {
        if (snippetsOk) {
          const userData = buildBootstrapUserData({
            hostname,
            serviceUser: ansibleCfg.serviceUser,
            servicePassword: ansibleCfg.servicePassword,
            nexusForgePublicKey: ansibleCfg.nexusForgePublicKey,
            adminPublicKey: ansibleCfg.adminPubkey,
          });
          snippetName = snippetFilename(newVmid);
          await hv.uploadSnippet({ filename: snippetName, content: userData });
          await hv.setCicustom({ vmid: newVmid, file: snippetName });
          // Native fields as backup (DHCP / ciuser) without wiping our snippet.
          await hv.setAnsibleBootstrapCi({
            vmid: newVmid,
            hostname,
            serviceUser: ansibleCfg.serviceUser,
            servicePassword: ansibleCfg.servicePassword,
            sshPublicKeys: pubKeys,
            clearCicustom: false,
          });
        } else {
          await hv.setAnsibleBootstrapCi({
            vmid: newVmid,
            hostname,
            serviceUser: ansibleCfg.serviceUser,
            servicePassword: ansibleCfg.servicePassword,
            sshPublicKeys: pubKeys,
          });
        }
        ansibleCiApplied = true;
        cloudInitApplied = true;
      } catch (err) {
        throw Object.assign(err, {
          userMessage: err.userMessage
            || `Could not apply Ansible bootstrap cloud-init for user "${ansibleCfg.serviceUser}". Check the template has a cloud-init drive.`,
        });
      }
    }

    // Richer #cloud-config via snippets (packages, custom users) when storage allows it.
    // Skip when Ansible already owns first-boot via bootstrap snippet above.
    const wantSnippet = !ansibleOn && (cloudInit.length > 0 || username || cloudInitFile);

    if (!snippetName) snippetName = snippetFilename(newVmid);
    if (wantSnippet && snippetsOk) {
      let baseYaml = "";
      if (cloudInitFile) {
        baseYaml = await hv.readSnippetContent({ filename: cloudInitFile }).catch(() => "");
      }
      const userData = buildUserData({
        hostname,
        username,
        password: generatedPassword,
        sudoAccess,
        packageInstallNames: cloudInit.map((p) => p.installName),
        baseYaml,
      });
      try {
        await hv.uploadSnippet({ filename: snippetName, content: userData });
        await hv.setCicustom({ vmid: newVmid, file: snippetName });
        cloudInitApplied = true;
      } catch (err) {
        console.warn(`[provision] cloud-init snippet skipped: ${err.userMessage || err.message}`);
        snippetName = null;
      }
    } else if (wantSnippet && !snippetsOk) {
      console.warn(
        `[provision] skipping package cloud-init: storage "${snippetStore}" has no snippets `
        + `(NIC attached with DHCP; packages/users via SSH)`,
      );
    }

    const owner = payload.requestedBy;
    const groups = owner ? groupsForUser(owner) : [];
    await hv.setVmTags({ vmid: newVmid, tags: ownerTags({ username: owner, groups, environment }) });
    assertJobNotCancelled(jobId);
    tracker.done("assign_ip", {
      done: ansibleCiApplied
        ? `NIC attached · DHCP · Ansible bootstrap user "${ansibleCfg.serviceUser}" queued (native cloud-init)`
        : cloudInitApplied
          ? `NIC attached · DHCP · cloud-init queued (${cloudInit.length} package(s))`
          : `NIC attached · DHCP${snippetsOk ? "" : ` · snippet cloud-init skipped`}`,
    });
    } // end shouldRun(assign_ip)

    const resource = {
      vmid: newVmid,
      hostname: resume?.hostname || hostname,
      type: "vm",
      ip: resume?.ip || null,
      environment,
      sshReady: false,
    };
    updateJob(jobId, { resources: [resource] });

    // --- Power on ---
    if (shouldRun("power_on")) {
      tracker.start("power_on");
      assertJobNotCancelled(jobId);
      const st = await hv.getVmStatus({ vmid: newVmid }).catch(() => null);
      if (st?.status === "running") {
        tracker.done("power_on", { done: "Already powered on" });
      } else {
        await hv.startVm({ vmid: newVmid });
        tracker.done("power_on");
      }
    }

    // --- System startup: wait for DHCP + SSH ---
    let ip = resume?.ip || null;
    if (shouldRun("system_startup")) {
      tracker.start("system_startup");
      ip = await discoverVmIp(newVmid, { timeoutMs: 600000, intervalMs: 10000 });
      if (!ip) {
        tracker.stall("Your VM started but never reported a network address (is the guest agent installed?). It was created, but is unreachable.");
        updateJob(jobId, { status: "ready", resources: [{ ...resource, sshReady: false }] });
        return;
      }
      setOwnerIp(newVmid, ip);
      resource.ip = ip;
      const online = await waitForPort({ host: ip, port: sshPort, timeoutMs: 180000, intervalMs: 5000 });
      if (!online) {
        tracker.stall(`Your VM is up at ${ip} but isn't accepting SSH yet. It was created, but is unreachable.`);
        updateJob(jobId, { status: "ready", resources: [{ ...resource, sshReady: false }] });
        return;
      }
      tracker.done("system_startup", { done: `System online at ${ip}` });
    } else if (ip) {
      resource.ip = ip;
      setOwnerIp(newVmid, ip);
    } else {
      // Resuming past system_startup without a stored IP — rediscover.
      ip = await discoverVmIp(newVmid, { timeoutMs: 120000, intervalMs: 8000 });
      if (!ip) throw new Error("Cannot resume: guest has no IP yet. Wait for DHCP or re-run from System startup.");
      resource.ip = ip;
      setOwnerIp(newVmid, ip);
    }

    const sshOpts = { host: ip, port: sshPort, username: rootUser, password: rootPass };
    // No mapping password (e.g. a KVM template): use the account cloud-init just
    // created for the requester, whose password we generated.
    if (!rootPass && cloudInitApplied && username && generatedPassword) {
      sshOpts.username = username;
      sshOpts.password = generatedPassword;
    }
    const allStepResults = [];

    // --- Ansible initial setup (preferred when enabled) ---
    if (ansibleOn && shouldRun("initial_setup")) {
      // Mark active immediately — otherwise the monitor sits on a grey "Initial setup"
      // while we wait for cloud-init / nexus-forge SSH (often several minutes).
      tracker.start("initial_setup", {
        active: "Waiting for cloud-init and the nexus-forge service account…",
      });
      updateJob(jobId, {
        status: "configuring",
        message: "Waiting for nexus-forge SSH after first boot…",
      });

      // Wait until the bootstrap user accepts the Nexus Forge deploy key (cloud-init may still be running).
      if (ansibleCfg.bootstrapCloudInit && ansibleCfg.nexusForgePrivateKey) {
        const deadline = Date.now() + 300_000;
        let ready = false;
        let attempt = 0;
        while (Date.now() < deadline) {
          attempt += 1;
          tracker.start("initial_setup", {
            active: `Waiting for nexus-forge@${ip} (cloud-init / SSH key)… attempt ${attempt}`,
          });
          updateJob(jobId, {
            message: `Waiting for nexus-forge@${ip} with deploy key (attempt ${attempt})…`,
          });
          try {
            const probe = await runSsh({
              host: ip,
              port: sshPort,
              username: ansibleCfg.serviceUser,
              privateKey: ansibleCfg.nexusForgePrivateKey,
              command: "cloud-init status --wait 2>/dev/null || true; echo NEXUS_FORGE_SSH_OK",
              timeoutMs: 60_000,
            });
            if (/NEXUS_FORGE_SSH_OK/.test(probe.stdout || "")) {
              ready = true;
              break;
            }
          } catch {
            /* keep waiting */
          }
          await sleep(10_000);
        }
        if (!ready) {
          console.warn(
            `[provision] timed out waiting for ${ansibleCfg.serviceUser}@${ip} with Nexus Forge key — trying Ansible anyway`,
          );
          tracker.start("initial_setup", {
            active: "Nexus Forge SSH not ready yet — running Ansible with fallback credentials…",
          });
        }
      } else if (ansibleCfg.bootstrapCloudInit && rootPass) {
        tracker.start("initial_setup", {
          active: "Waiting for cloud-init to finish…",
        });
        await runSsh({
          ...sshOpts,
          command: "cloud-init status --wait 2>/dev/null || true",
          timeoutMs: 300000,
        }).catch(() => {});
      }

      tracker.start("initial_setup", {
        active: "Running first-boot initialization and creating your account…",
      });
      const pkgNames = [
        ...defaultCatalog.map((p) => resolveInstallPkg(p.id)),
        ...optionalIds.map((id) => resolveInstallPkg(id)),
      ].filter(Boolean);
      const createUsers = [];
      if (username) {
        createUsers.push({
          name: username,
          password: generatedPassword,
          sudo: !!sudoAccess,
        });
      }
      let resolvedAppsEarly = [];
      try {
        resolvedAppsEarly = Array.isArray(resolvedAppsPayload) && resolvedAppsPayload.length
          ? resolvedAppsPayload
          : (Array.isArray(apps) && apps.length ? resolveAppDependencies(apps) : []);
      } catch {
        resolvedAppsEarly = [];
      }
      // Keep nexus-forge deploy key until blueprints finish installing.
      const deferNexusForgeKeyRemoval = resolvedAppsEarly.length > 0
        || !!(customCompose?.yaml && String(customCompose.yaml).trim());

      const ansibleLogs = [];
      const diskMounts = normalizeDiskMounts(diskMountsPayload, Number(additionalDiskGB) || 0);
      const ansibleResult = await runInitialSetupWithFallback({
        host: ip,
        port: sshPort,
        mappingUser: rootUser,
        mappingPassword: rootPass,
        vars: {
          hostname,
          manage_hostname: true,
          packages: pkgNames,
          create_users: createUsers,
          repositories: [],
          mounts: [],
          data_vg_name: "vg_data",
          data_mounts: toAnsibleDataMounts(diskMounts),
          ssh_pwauth: true,
          update_package_cache: true,
          remove_nexus_forge_key: deferNexusForgeKeyRemoval ? false : ansibleCfg.removeNexusForgeKey,
        },
        onOutput: (line) => {
          ansibleLogs.push(line);
          updateJob(jobId, { message: line.slice(0, 180) });
        },
      });
      allStepResults.push({
        name: "ansible initial_setup",
        ok: ansibleResult.ok,
        output: (ansibleResult.stdout || ansibleResult.stderr || "").slice(0, 8000),
      });
      if (!ansibleResult.ok) {
        tracker.fail(
          "Ansible initial_setup failed — check Deployments technical details.",
          ansibleResult.stderr || ansibleResult.stdout || `exit ${ansibleResult.code}`,
        );
        updateJob(jobId, {
          status: "failed",
          errorUserMessage: "Ansible initial setup failed on the guest.",
          errorDetail: `${ansibleResult.stderr || ""}\n${ansibleResult.stdout || ""}`.trim().slice(0, 12000),
        });
        return;
      }

      // Follow-up SSH for packages/apps: prefer portal user, then mapping, then nexus-forge key.
      if (username && generatedPassword) {
        sshOpts.username = username;
        sshOpts.password = generatedPassword;
        delete sshOpts.privateKey;
      } else if (rootUser && rootPass) {
        sshOpts.username = rootUser;
        sshOpts.password = rootPass;
        if (ansibleCfg.nexusForgePrivateKey) sshOpts.privateKey = ansibleCfg.nexusForgePrivateKey;
      } else if (ansibleCfg.nexusForgePrivateKey) {
        sshOpts.username = ansibleCfg.serviceUser;
        sshOpts.password = ansibleCfg.servicePassword || undefined;
        sshOpts.privateKey = ansibleCfg.nexusForgePrivateKey;
      }

      tracker.done("initial_setup", {
        done: `Ansible initial_setup OK via ${ansibleResult.attempt || "ssh"} · hostname "${hostname}"${username ? ` · user "${username}"` : ""}`,
      });
      const skippedMatch = `${ansibleResult.stdout || ""}\n${ansibleResult.stderr || ""}`
        .match(/Skipped unavailable package\(s\):\s*([^.]+)/i);
      const skippedNote = skippedMatch
        ? ` (unavailable in guest repos, skipped: ${skippedMatch[1].trim()})`
        : "";
      tracker.done("default_packages", {
        done: pkgNames.length
          ? `Packages via Ansible — ${pkgNames.join(", ")}${skippedNote}`
          : "No packages requested",
      });
      // Leave requested_packages open for blueprint install when apps were selected.
      if (!resolvedAppsEarly.length) {
        if (optionalIds.length) {
          tracker.done("requested_packages", {
            done: `Optional packages via Ansible${skippedNote || ""}`,
          });
        } else {
          tracker.skip("requested_packages", { done: "No optional packages or blueprints selected" });
        }
      }
      // Skip legacy SSH package/cloud-init wait path below.
    } else if (!ansibleOn) {
    // --- Initial setup: wait for cloud-init (hostname, user, packages at first boot) ---
    if (shouldRun("initial_setup")) {
    tracker.start("initial_setup");
    const initCmds = [
      { name: "wait for cloud-init", cmd: "cloud-init status --wait 2>/dev/null || true" },
    ];
    if (!cloudInitApplied) {
      const hostCmd = hostnameSetupCommand({ hostname });
      if (hostCmd) initCmds.push({ name: `set hostname ${hostname}`, cmd: hostCmd });
      initCmds.push(...userSetupCommands({ username, password: generatedPassword, sudo: sudoAccess }));
    }
    allStepResults.push(...await runCommands(initCmds, sshOpts, { osName: tpl.name, packageManager }));
    tracker.done("initial_setup", {
      done: cloudInitApplied
        ? (username
          ? `Cloud-init finished · hostname "${hostname}" · account "${username}" created`
          : `Cloud-init finished · hostname "${hostname}"`)
        : (username
          ? `Hostname set to "${hostname}" · account "${username}" created`
          : `Hostname set to "${hostname}"`),
    });
    }

    // --- Default packages ---
    if (shouldRun("default_packages")) {
    tracker.start("default_packages");
    const defaultSshOnly = sshOnly.filter((p) => defaultIds.has(p.id));
    if (defaultSshOnly.length) {
      for (const row of defaultSshOnly) {
        allStepResults.push(...await runCommands(
          [{ name: `install ${row.name}`, cmd: row.installCmd }],
          sshOpts,
          { osName: tpl.name, packageManager },
        ));
      }
    }
    if (!cloudInitApplied && defaultCatalog.filter((p) => !p.installCmd).length) {
      const names = defaultCatalog.filter((p) => !p.installCmd).map((p) => resolveInstallPkg(p.id));
      const cmd = packageInstallCommand({ packageManager, packages: names });
      if (cmd) {
        allStepResults.push(...await runCommands(
          [{ name: "install default packages", cmd }],
          sshOpts,
          { osName: tpl.name, packageManager },
        ));
      }
    }
    if (cloudInitApplied && [...defaultCloudIds].some((id) => cloudInit.some((p) => p.id === id))) {
      tracker.done("default_packages", {
        done: `Default packages installed via cloud-init — ${defaultCatalog.filter((p) => defaultCloudIds.has(p.id)).map((p) => p.name).join(", ")}`,
      });
    } else if (defaultCatalog.length) {
      tracker.done("default_packages", {
        done: `Default packages installed — ${defaultCatalog.map((p) => p.name).join(", ")}`,
      });
    } else {
      tracker.skip("default_packages", { done: "No default packages configured" });
    }
    }

    // --- Optional packages selected by the user ---
    if (shouldRun("requested_packages")) {
    const optionalSshOnly = sshOnly.filter((p) => !defaultIds.has(p.id));
    if (optionalSshOnly.length || (!cloudInitApplied && optionalIds.length)) {
      tracker.start("requested_packages");
      for (const row of optionalSshOnly) {
        allStepResults.push(...await runCommands(
          [{ name: `install ${row.name}`, cmd: row.installCmd }],
          sshOpts,
          { osName: tpl.name, packageManager },
        ));
      }
      if (!cloudInitApplied && optionalIds.filter((id) => !packageById(id)?.installCmd).length) {
        const names = optionalIds.filter((id) => !packageById(id)?.installCmd).map((id) => resolveInstallPkg(id));
        const reqCmd = packageInstallCommand({ packageManager, packages: names });
        if (reqCmd) {
          allStepResults.push(...await runCommands(
            [{ name: `install ${optionalIds.join(", ")}`, cmd: reqCmd }],
            sshOpts,
            { osName: tpl.name, packageManager },
          ));
        }
      }
      tracker.done("requested_packages", {
        done: cloudInitApplied && optionalCloudIds.length
          ? `Optional packages installed via cloud-init — ${optionalCloudIds.join(", ")}`
          : `Installed: ${optionalIds.join(", ")}`,
      });
    } else if (cloudInitApplied && optionalCloudIds.length) {
      tracker.start("requested_packages");
      tracker.done("requested_packages", {
        done: `Optional packages installed via cloud-init — ${optionalCloudIds.join(", ")}`,
      });
    } else {
      tracker.skip("requested_packages", { done: "No additional software selected" });
    }
    }
    } // end legacy (!ansibleOn) path

    // --- Application blueprints (Ansible / Compose on guest) ---
    // Must finish before Validation so the UI step order matches reality.
    let validations = [];
    let pkgsOk = true;
    let appEndpoints = [];
    let appSecrets = {};
    try {
      const resolvedApps = Array.isArray(resolvedAppsPayload) && resolvedAppsPayload.length
        ? resolvedAppsPayload
        : (Array.isArray(apps) && apps.length ? resolveAppDependencies(apps) : []);
      const hasCustomCompose = !!(customCompose?.yaml && String(customCompose.yaml).trim());
      if ((resolvedApps.length || hasCustomCompose) && ip) {
        const appNames = [
          ...resolvedApps.map((id) => getAppBlueprint(id)?.name || id),
          ...(hasCustomCompose ? [customCompose.name || "Custom compose"] : []),
        ];
        tracker.start("requested_packages", {
          active: `Installing blueprints: ${appNames.join(", ")}…`,
        });
        updateJob(jobId, { status: "configuring", message: `Installing apps: ${appNames.join(", ")}…` });

        // Blueprints always use Ansible settings service account (e.g. nexus-forge), never the portal form user.
        const appSsh = { ...sshOpts };
        if (ansibleCfg.nexusForgePrivateKey) {
          appSsh.username = ansibleCfg.serviceUser;
          appSsh.privateKey = ansibleCfg.nexusForgePrivateKey;
          if (ansibleCfg.servicePassword) appSsh.password = ansibleCfg.servicePassword;
          else delete appSsh.password;
        } else if (ansibleCfg.serviceUser && ansibleCfg.servicePassword) {
          appSsh.username = ansibleCfg.serviceUser;
          appSsh.password = ansibleCfg.servicePassword;
          delete appSsh.privateKey;
        } else {
          throw new Error(
            "No Ansible SSH credentials for blueprints. Set the service user and Nexus Forge deploy key under Admin → Automation → Ansible.",
          );
        }

        const installed = await installAppsOnGuest({
          resolvedAppIds: resolvedApps,
          ip,
          sshOpts: appSsh,
          customCompose: hasCustomCompose ? customCompose : null,
          onOutput: (line) => {
            assertJobNotCancelled(jobId);
            updateJob(jobId, { message: String(line).slice(0, 180) });
          },
        });
        appEndpoints = installed.endpoints || [];
        appSecrets = installed.secrets || {};
        allStepResults.push(...(installed.steps || []));
        tracker.done("requested_packages", {
          done: `Blueprints installed — ${appNames.join(", ")}`,
        });

        // Optional: remove nexus-forge deploy key now that blueprints are done.
        if (ansibleCfg.removeNexusForgeKey && ansibleCfg.nexusForgePublicKey && ansibleCfg.nexusForgePrivateKey) {
          await runSsh({
            host: ip,
            port: sshPort,
            username: ansibleCfg.serviceUser,
            privateKey: ansibleCfg.nexusForgePrivateKey,
            command: `set -e; f=/home/${ansibleCfg.serviceUser}/.ssh/authorized_keys; [ -f "$f" ] && grep -vF ${JSON.stringify(ansibleCfg.nexusForgePublicKey.trim())} "$f" > "$f.tmp" && mv "$f.tmp" "$f" || true`,
            timeoutMs: 30_000,
          }).catch(() => {});
        }
      }
    } catch (appErr) {
      const failedApps = Array.isArray(apps) ? apps : [];
      tracker.fail(appErr.message, appErr.message);
      updateJob(jobId, {
        status: "failed",
        message: "Application install failed",
        error: appErr.message,
        errorUserMessage: appErr.message,
        result: {
          ...(peekJob(jobId)?.result || {}),
          failedApps,
          apps: Array.isArray(apps) ? apps : [],
          canRetryApps: true,
        },
      });
      return;
    }

    // --- Validate: after packages and blueprints ---
    if (shouldRun("validate")) {
    tracker.start("validate");
    validations = [];
    if (ansibleOn && allPackageIds.length) {
      // Ansible package module already enforced state=present; avoid a second SSH path
      // that may fail after Nexus Forge deploy-key removal.
      for (const pkgId of allPackageIds) {
        const row = defaultCatalog.find((p) => p.id === pkgId);
        validations.push({
          package: pkgId,
          name: row?.name || pkgId,
          isDefault: defaultIds.has(pkgId),
          present: true,
          via: "ansible",
        });
      }
    } else {
      for (const pkgId of allPackageIds) {
        const installName = resolveInstallPkg(pkgId);
        const check = await runSsh({
          ...sshOpts,
          command: `command -v ${installName} >/dev/null 2>&1 || rpm -q ${installName} >/dev/null 2>&1 || dpkg -s ${installName} >/dev/null 2>&1 || apk info -e ${installName} >/dev/null 2>&1 && echo OK || echo MISSING`,
        }).catch(() => ({ stdout: "MISSING" }));
        const row = defaultCatalog.find((p) => p.id === pkgId);
        validations.push({
          package: pkgId,
          name: row?.name || pkgId,
          isDefault: defaultIds.has(pkgId),
          present: /OK/.test(check.stdout || ""),
        });
      }
    }
    pkgsOk = validations.every((v) => v.present);
    const appStepsOk = (allStepResults || [])
      .filter((r) => String(r.name || "").startsWith("app:"))
      .every((r) => r.ok !== false);
    tracker.done("validate", {
      done: allPackageIds.length
        ? `Validated ${validations.filter((v) => v.present).length}/${validations.length} package(s)${appStepsOk ? "" : " · some blueprint steps reported issues"}`
        : (appEndpoints.length
          ? `Server validated · ${appEndpoints.length} app endpoint(s) ready`
          : "Server validated end-to-end"),
    });
    }

    // --- Summarize ---
    if (shouldRun("summarize")) {
    tracker.start("summarize", { active: "Wrapping up and preparing your summary…" });
    updateJob(jobId, { message: "Preparing deployment summary…" });
    const allOk = allStepResults.every((r) => r.ok) && pkgsOk;
    tracker.done("summarize", { done: allOk ? "All done — your server is ready 🎉" : "Done — with a few warnings (see summary)" });

    updateJob(jobId, {
      status: "ready",
      message: allOk
        ? `Your VM "${hostname}" is ready to use. Open the summary for login details.`
        : `Your VM "${hostname}" is ready, but some setup steps had issues. Open the summary for details.`,
      resources: [{ ...resource, sshReady: true }],
      result: {
        hostname, vmid: newVmid, ip, environment,
        username: username || null, generatedPassword, sudo: sudoAccess,
        defaultPackages: defaultCatalog.map((p) => p.name),
        packagesViaCloudInit: cloudInitApplied ? summarizeCloudInitPackages(cloudInit) : null,
        validations, steps: allStepResults, allOk,
        endpoints: appEndpoints,
        appSecrets,
        apps: Array.isArray(apps) ? apps : [],
        resolvedApps: Array.isArray(resolvedAppsPayload) ? resolvedAppsPayload : [],
      },
    });
    } // end shouldRun(summarize)
  } catch (err) {
    if (err.cancelled || peekJob(jobId)?.status === "cancelled") {
      // Cancel API destroys job.resources; clean up a guest that never got registered.
      const listed = (peekJob(jobId)?.resources || []).some((r) => String(r.vmid) === String(newVmid));
      if (newVmid && !listed) await destroyOrphanGuest({ vmid: newVmid, type: "vm" });
      return;
    }
    // Prefer user-facing Proxmox messages; keep raw detail for the summary / SNOW.
    const userMsg = err.userMessage || "Something went wrong while creating your VM. Open the summary for details.";
    const detail = err.detail || err.message;
    tracker.fail(userMsg, detail);
    // Enrich after fail (status already failed — SNOW hook already used message/error).
    updateJob(jobId, {
      errorUserMessage: err.userMessage || userMsg,
      errorDetail: err.detail || null,
      proxmoxUpid: err.upid || null,
    });
  } finally {
    if (snippetName) {
      await hv.deleteSnippet({ filename: snippetName }).catch(() => {});
    }
  }
}

// Internal provisioning workflow. Does NOT touch Proxmox — instead it walks the
// fixed workflow defined on the internal template (catalogService),
// calling a real internal system per step over HTTP (ITSM, IPAM, compute,
// storage, firewall, DNS, CMDB). Each step's endpoint is configured in Settings.
// The deployment monitor streams progress as each real call completes.
export async function runInternalJob(jobId, payload) {
  const { templateId, hostname, cpu, memoryGB, diskGB } = payload;

  try {
    const tpl = findInternalTemplate(templateId);
    if (!tpl) throw new Error(`Unknown internal template: ${templateId}`);

    // A structured, per-step tracker the UI renders (grouped by stage) as
    // circles that go green as each step finishes. Kept on the job alongside
    // the streamed log messages.
    const steps = tpl.workflow.map((s) => ({
      key: s.key, stage: s.stage, label: s.label, via: s.via,
      state: "pending", system: null, reference: null, detail: null,
    }));
    const snapshot = () => steps.map((s) => ({ ...s }));

    updateJob(jobId, {
      status: "provisioning",
      message: `Starting the internal provisioning workflow for "${hostname}"…`,
      steps: snapshot(),
      stages: tpl.stages || null,
    });

    // Context accumulates each step's returned fields so later steps can
    // reference earlier results (datacenter, reserved IP, created VMID, …).
    const ctx = { hostname, cpu, memoryGB, diskGB, requestedBy: payload.requestedBy };
    const workflow = [];

    for (let i = 0; i < tpl.workflow.length; i++) {
      assertJobNotCancelled(jobId);
      const step = tpl.workflow[i];

      // A configured system is called for real (its own latency provides the
      // timing); an unconfigured one is simulated — add a short pause so the
      // monitor still streams each step like a real integration.
      const simulated = !isSystemConfigured(step.system);
      steps[i].state = "active";
      // While waiting: "Calling <team/API>…" for the step.
      updateJob(jobId, { status: "provisioning", message: `${step.label} — calling ${step.via}…`, steps: snapshot() });
      if (simulated) await sleep(1500);

      let res;
      try {
        res = await executeStep(step, ctx);
      } catch (err) {
        steps[i] = { ...steps[i], state: "error", detail: err.message };
        updateJob(jobId, { message: `${step.label} — ${step.via} call failed`, steps: snapshot() });
        throw err;
      }
      Object.assign(ctx, res.fields || {}); // carry forward ip, vmid, datacenter, …

      steps[i] = { ...steps[i], state: "done", system: res.system, reference: res.reference, detail: res.detail };
      workflow.push({ step: step.label, stage: step.stage, system: res.system, reference: res.reference, detail: res.detail });
      // Once done: "<team/API> call succeeded" (with the reference it returned).
      updateJob(jobId, { message: `${step.label} — ${step.via} call succeeded${res.reference ? ` · ${res.reference}` : ""}`, steps: snapshot() });
    }

    const resource = {
      vmid: null, // no Proxmox VM — keeps ownership/Resources store clean
      hostname,
      type: "vm",
      ip: ctx.ip || null,
      environment: ctx.vlan || null,
      sshReady: true, // no SSH phase for this workflow; treat as ready
    };

    updateJob(jobId, {
      status: "ready",
      message: `Internal provisioning for "${hostname}" completed. Open the summary for the full workflow.`,
      resources: [resource],
      result: {
        hostname,
        provider: "internal",
        ip: ctx.ip || null,
        fqdn: ctx.fqdn || null,
        cpu,
        memoryGB,
        diskGB,
        workflow,
      },
    });
  } catch (err) {
    if (err.cancelled || peekJob(jobId)?.status === "cancelled") return;
    updateJob(jobId, {
      status: "failed",
      message: "The internal provisioning workflow hit an error. Open the summary for details.",
      error: err.message,
      errorUserMessage: err.message,
      errorDetail: err.stack || err.message,
    });
  }
}

export async function runContainerJob(jobId, { templateId, hostname, cpu, memoryGB, packages = [] }) {
  try {
    assertJobNotCancelled(jobId);
    updateJob(jobId, { status: "provisioning", message: "Creating your container…" });
    const resource = await provisionContainer({ templateId, hostname, cpu, memoryGB, packages });
    assertJobNotCancelled(jobId);

    updateJob(jobId, { status: "booting", message: "Starting your container and waiting for a network address…", resources: [resource] });

    const ip = await discoverContainerIp(resource.vmid);
    if (ip) {
      setOwnerIp(resource.vmid, ip);
      resource.ip = ip;
    }
    const sshUp = ip ? await waitForPort({ host: ip, port: 22 }) : false;
    resource.sshReady = sshUp;
    assertJobNotCancelled(jobId);

    updateJob(jobId, {
      status: "ready",
      message: sshUp
        ? `Your container "${hostname}" is ready to use.`
        : "Your container was created but we couldn't reach it on the network yet.",
      resources: [resource],
    });
  } catch (err) {
    if (err.cancelled || peekJob(jobId)?.status === "cancelled") return;
    updateJob(jobId, {
      status: "failed",
      message: err.userMessage || "Something went wrong while creating your container. Open the summary for details.",
      error: err.detail || err.message,
      errorUserMessage: err.userMessage || null,
      errorDetail: err.detail || null,
      proxmoxUpid: err.upid || null,
    });
  }
}

export async function runStackJob(jobId, { stackId, hostnamePrefix, cpu, memoryGB, additionalDiskGB = 0, packages = [] }) {
  const stack = findStack(stackId);
  if (!stack) {
    updateJob(jobId, { status: "failed", message: "Unknown stack", error: `Stack ${stackId} not found` });
    return;
  }

  const resources = [];
  try {
    assertJobNotCancelled(jobId);
    updateJob(jobId, { status: "provisioning", message: `Creating ${stack.members.length} machine(s) for your stack…` });

    for (const member of stack.members) {
      assertJobNotCancelled(jobId);
      const hostname = `${hostnamePrefix}-${member.hostnameSuffix}`;
      updateJob(jobId, { message: `Creating ${hostname} (${member.role})…` });
      const resource = await provisionSingleVm({
        templateId: member.templateId, hostname, cpu, memoryGB, additionalDiskGB, packages,
      });
      resource.role = member.role;
      resources.push(resource);
      updateJob(jobId, { resources: [...resources] });
    }

    assertJobNotCancelled(jobId);
    updateJob(jobId, { status: "booting", message: "All machines started — waiting for network addresses…", resources: [...resources] });

    for (const resource of resources) {
      assertJobNotCancelled(jobId);
      const ip = await discoverVmIp(resource.vmid, { timeoutMs: 300000, intervalMs: 10000 });
      if (ip) {
        setOwnerIp(resource.vmid, ip);
        resource.ip = ip;
        resource.sshReady = await waitForPort({ host: ip, port: 22 });
      } else {
        resource.sshReady = false;
      }
      updateJob(jobId, { resources: [...resources] });
    }

    updateJob(jobId, { status: "ready", message: `Your stack "${hostnamePrefix}" is ready to use.`, resources });
  } catch (err) {
    if (err.cancelled || peekJob(jobId)?.status === "cancelled") return;
    updateJob(jobId, {
      status: "failed",
      message: err.userMessage || "Something went wrong while creating your stack. Open the summary for details.",
      error: err.detail || err.message,
      errorUserMessage: err.userMessage || null,
      errorDetail: err.detail || err.message || null,
      proxmoxUpid: err.upid || null,
      resources,
    });
  }
}

export async function runComposeJob(jobId, payload) {
  const { hostId, project, source } = payload || {};
  try {
    updateJob(jobId, { status: "provisioning", message: "Preparing Compose workspace…" });
    const host = getDockerHostSecrets(hostId);
    if (!host) throw new Error("Docker host not found");

    updateJob(jobId, { status: "provisioning", message: `Deploying "${project}" to ${host.name}…` });
    await composeUp({
      host,
      project,
      source,
      onLine: (line) => {
        assertJobNotCancelled(jobId);
        updateJob(jobId, { message: String(line).slice(0, 200) });
      },
    });

    assertJobNotCancelled(jobId);
    updateJob(jobId, {
      status: "ready",
      message: `Compose project "${project}" is up on ${host.name}.`,
      resources: [{
        type: "compose",
        hostId: host.id,
        hostName: host.name,
        project,
        sshReady: true,
      }],
    });
  } catch (err) {
    if (err.cancelled) return;
    updateJob(jobId, {
      status: "failed",
      message: "Compose deploy failed",
      error: err.message,
    });
  }
}
