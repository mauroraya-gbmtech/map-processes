import { exec } from "child_process";
import { parseArgs } from "node:util";
import { promisify } from "util";

import {
  ElasticLoadBalancingV2Client,
  DescribeTargetGroupsCommand,
  DescribeTargetHealthCommand,
  DescribeLoadBalancersCommand,
  DescribeListenersCommand,
  DescribeRulesCommand,
} from "@aws-sdk/client-elastic-load-balancing-v2";

const execAsync = promisify(exec);

const { values } = parseArgs({
  options: {
    "accessKeyId": { type: "string" },
    "secretAccessKey": { type: "string" },
    "instanceId": { type: "string" },
    "instanceName": { type: "string" },
  },
  strict: true,
});

const { accessKeyId, secretAccessKey, instanceId, instanceName } = values;

const client = new ElasticLoadBalancingV2Client({
  region: "us-east-1",
  credentials: {
    accessKeyId,
    secretAccessKey,
  },
});

async function getPorts() {
  const command = "ss -tuln | awk 'NR > 1 {print $5}' | cut -d: -f2 | sort -n | uniq";
  const { stdout } = await execAsync(command);
  return stdout
    .trim()
    .split("\n")
    .map(Number)
    .filter(Boolean);
}

async function getTargetGroups() {
  return await client.send(new DescribeTargetGroupsCommand()) ?? [];
}

async function getTargetHealthDescriptions(TargetGroupArn) {
  return await client.send(new DescribeTargetHealthCommand({ TargetGroupArn })) ?? [];
}

async function getLoadBalancers() {
  return await client.send(new DescribeLoadBalancersCommand()) ?? [];
}

(async () => {
  const totalStart = performance.now();

  const ports = await getPorts();
  console.log("================== PORTS ==================");
  console.log(ports);
  console.log("===========================================\n");

  const { TargetGroups } = await getTargetGroups();
  console.log("============== TARGET GROUPS ==============");
  const foo = TargetGroups.filter(tg => [3003, 3250, 3000].includes(tg.Port));
  console.log(foo);
  console.log("===========================================\n");

  const matchedGroupsPromises = TargetGroups.map(async (tg) => {
    const { TargetGroupArn } = tg;
    const { TargetHealthDescriptions } = await getTargetHealthDescriptions(TargetGroupArn);

    const target = TargetHealthDescriptions.find(
      thd => thd.Target?.Id === instanceId
    );
    if (!target) return null;

    const targetPort = target.Target?.Port;
    const isPortActive = ports.includes(targetPort);

    if (!isPortActive) return null;

    return {
      ...tg,
      EffectivePort: targetPort,
    };
  });

  const matchedGroupsResolved = await Promise.all(matchedGroupsPromises);
  const filteredMatchedGroups = matchedGroupsResolved.filter(Boolean);

  console.log("======== TARGET GROUPS (FILTRADOS) ========");
  console.log(filteredMatchedGroups.slice(0, 5));
  console.log("===========================================\n");

  const matchedTargetPorts = filteredMatchedGroups.map(
    tg => tg.EffectivePort ?? tg.Port
  );

  console.log("Matched target group ports:", matchedTargetPorts);

  const { LoadBalancers } = await getLoadBalancers();

  const lbListenerRulePromises = LoadBalancers.map(async (lb) => {
    const { Listeners = [] } = await client.send(
      new DescribeListenersCommand({ LoadBalancerArn: lb.LoadBalancerArn })
    );

    const listenerRulesArrays = await Promise.all(
      Listeners.map(async (listener) => {
        const { Rules = [] } = await client.send(
          new DescribeRulesCommand({ ListenerArn: listener.ListenerArn })
        );
        return Rules.map(rule => ({
          lb,
          listener,
          rule,
        }));
      })
    );

    return listenerRulesArrays.flat();
  });

  const nested = await Promise.all(lbListenerRulePromises);
  const allRuleEntries = nested.flat();

  const hostHeaderMatches = [];

  for (const entry of allRuleEntries) {
    const { lb, listener, rule } = entry;
    const forwardAction = (rule.Actions || []).find(a => a.Type === "forward");
    if (!forwardAction) continue;

    const targets = forwardAction.TargetGroupArn
      ? [forwardAction.TargetGroupArn]
      : (forwardAction.ForwardConfig?.TargetGroups || []).map(t => t.TargetGroupArn);

    if (!targets || targets.length === 0) continue;

    const isRelevant = targets.some(arn =>
      filteredMatchedGroups.some(tg => tg.TargetGroupArn === arn)
    );
    if (!isRelevant) continue;

    const hostConds = (rule.Conditions || []).filter(c => c.Field === "host-header");

    for (const cond of hostConds) {
      const hosts = cond.HostHeaderConfig?.Values || [];

      for (const host of hosts) {
        const targetGroup = filteredMatchedGroups.find(tg =>
          targets.includes(tg.TargetGroupArn)
        );
        const targetGroupPort = targetGroup
          ? targetGroup.EffectivePort ?? targetGroup.Port
          : null;

        hostHeaderMatches.push({
          LoadBalancerName: lb.LoadBalancerName,
          LoadBalancerDNS: lb.DNSName,
          TargetGroupPort: targetGroupPort,
          TargetGroupArns: targets,
          HostHeader: host,
        });
      }
    }
  }

  console.log("Host header matches:");
  console.dir(hostHeaderMatches, { depth: null, colors: true });

  const seenEntries = new Set();

  const rows = [];

  for (const match of hostHeaderMatches) {
    const port = match.TargetGroupPort;
    console.log({ port });

    const { stdout } = await execAsync(
      `pm2 jlist --silent 2>/dev/null | jq -er --argjson pid "$(lsof -ti :${port} -sTCP:LISTEN | head -n1 || echo 0)" '.[] | select(.pid == $pid) | .name' 2>/dev/null || true`,
      { encoding: "utf8" }
    );

    const processName = stdout.trim();

    const entry = {
      instanceName,
      processName,
      url: match.HostHeader,
    };

    const uniqueKey = `${processName}-${match.HostHeader}`;
    if (!seenEntries.has(uniqueKey)) {
      rows.push(entry);
      seenEntries.add(uniqueKey);
    }
  }

  console.table(rows);

  const totalEnd = performance.now();
  console.log(`🚀 Total runtime: ${((totalEnd - totalStart) / 1000).toFixed(2)}s`);
})();

//refatorar essa bagunça nss senhora