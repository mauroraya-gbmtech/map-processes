import { execSync } from "child_process";
import { 
  ElasticLoadBalancingV2Client, 
  DescribeTargetGroupsCommand,
  DescribeTargetHealthCommand,
  DescribeLoadBalancersCommand,
  DescribeListenersCommand,
  DescribeRulesCommand
} from "@aws-sdk/client-elastic-load-balancing-v2";

const region = "us-east-1";
const client = new ElasticLoadBalancingV2Client({ region });

const instanceId = "i-02efaf73d676f0fc8";

(async () => {
  const totalStart = performance.now();

  const output = execSync("ss -tuln | awk 'NR > 1 {print $5}' | cut -d: -f2 | sort -n | uniq", { encoding: 'utf8' });

  const ports = output
    .trim()
    .split('\n');

  const { TargetGroups = [] } = await client.send(
    new DescribeTargetGroupsCommand()
  );

  const candidateGroups = TargetGroups.filter(tg => 
    ports.includes(tg.Port)
  );

  const matchedGroupsPromises = candidateGroups.map(async (tg) => {
    const { TargetHealthDescriptions = [] } = await client.send(
      new DescribeTargetHealthCommand({ 
        TargetGroupArn: tg.TargetGroupArn 
      })
    );

    const isMember = TargetHealthDescriptions.some(thd => 
      thd.Target?.Id === instanceId
    );

    return isMember 
      ? tg 
      : null;
  });

  const matchedGroupsResolved = (
    await Promise.all(matchedGroupsPromises)
  )
  .filter(Boolean);

  const matchedTargetArns = matchedGroupsResolved.map(tg => tg.TargetGroupArn);

  console.log("Matched target groups:", matchedGroupsResolved.map(t => t.TargetGroupArn));

  const { LoadBalancers = [] } = await client.send(new DescribeLoadBalancersCommand());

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
          rule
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
      : (forwardAction.ForwardConfig?.TargetGroups || []).map(t => t.TargetGroupArn || t.TargetGroupArn);

    if (!targets || targets.length === 0) continue;

    const isRelevant = targets.some(arn => matchedTargetArns.includes(arn));
    if (!isRelevant) continue;

    const hostConds = (rule.Conditions || []).filter(c => c.Field === "host-header");

    for (const cond of hostConds) {
      const hosts = cond.HostHeaderConfig?.Values || [];

      for (const host of hosts) {
        hostHeaderMatches.push({
          LoadBalancerName: lb.LoadBalancerName,
          LoadBalancerDNS: lb.DNSName,
          ListenerPort: listener.Port,
          TargetGroupArns: targets,
          HostHeader: host,
        });
      }
    }
  }

  console.log("Host header matches:");
  console.dir(hostHeaderMatches, { depth: null, colors: true });

  const totalEnd = performance.now();
  console.log(`🚀 Total runtime: ${((totalEnd - totalStart) / 1000).toFixed(2)}s`);
})();
