// Offline checks for the CloudFormation templates that keep the ALB reachable
// only through CloudFront: the ALB security group takes traffic only from the
// CloudFront origin-facing prefix list, the listener answers 403 by default and
// forwards only requests that carry the secret X-Origin-Verify header, and
// CloudFront sends that header. Runs with `npx vitest run`; no AWS calls.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const here = path.dirname(fileURLToPath(import.meta.url));
const cfnDir = path.join(here, '..', 'cfn');

// --- CloudFormation YAML loader (understands the short-form intrinsic tags) ---
const INTRINSICS = [
  'Ref', 'Condition', 'GetAtt', 'Sub', 'If', 'Join', 'Select', 'Split', 'FindInMap',
  'Equals', 'Not', 'And', 'Or', 'GetAZs', 'Base64', 'ImportValue', 'Cidr', 'Transform',
];
const wrap = (name, value) => {
  const key = name === 'Ref' || name === 'Condition' ? name : `Fn::${name}`;
  if (name === 'GetAtt' && typeof value === 'string') {
    const i = value.indexOf('.');
    return { [key]: [value.slice(0, i), value.slice(i + 1)] };
  }
  return { [key]: value };
};
const customTags = INTRINSICS.flatMap((name) => {
  const tag = `!${name}`;
  return [
    { tag, resolve: (str) => wrap(name, str) },
    { tag, collection: 'seq', resolve: (seq) => wrap(name, seq.toJSON()) },
    { tag, collection: 'map', resolve: (map) => wrap(name, map.toJSON()) },
  ];
});
const load = (file) => parse(fs.readFileSync(path.join(cfnDir, 'templates', file), 'utf8'), { customTags });
const clone = (o) => JSON.parse(JSON.stringify(o));

// --- helpers ---------------------------------------------------------------
const CF_PREFIX_LIST = 'com.amazonaws.global.cloudfront.origin-facing';
const HEADER = 'X-Origin-Verify';
const ARN_EXPORT_SUFFIX = '-OriginVerifySecretArn';
const resourcesOfType = (t, type) => Object.entries(t.Resources).filter(([, r]) => r.Type === type);
const asList = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
// Matches the dynamic reference CloudFormation resolves from Secrets Manager.
const dynRef = (secretVar) => new RegExp(`^\\{\\{resolve:secretsmanager:\\$\\{${secretVar}\\}:SecretString:token\\}\\}$`);

// Returns a list of human-readable violations; an empty list means the origin protection intent holds.
export function originProtectionViolations(backend, frontend) {
  const v = [];
  const alb = backend.Resources;

  // 1. No security group (inline or standalone rule) opens anything to the internet.
  const ingressRules = [
    ...resourcesOfType(backend, 'AWS::EC2::SecurityGroup').flatMap(([n, r]) =>
      asList(r.Properties.SecurityGroupIngress).map((rule) => [n, rule])),
    ...resourcesOfType(backend, 'AWS::EC2::SecurityGroupIngress').map(([n, r]) => [n, r.Properties]),
  ];
  for (const [n, rule] of ingressRules) {
    if (rule.CidrIp === '0.0.0.0/0') v.push(`${n}: ingress from 0.0.0.0/0`);
    if (rule.CidrIpv6 === '::/0') v.push(`${n}: ingress from ::/0`);
  }

  // 2. ALB security group: TCP 80 from the CloudFront prefix list only.
  const albRules = asList(alb.ALBSecurityGroup?.Properties?.SecurityGroupIngress);
  if (albRules.length !== 1) v.push(`ALBSecurityGroup: expected exactly 1 ingress rule, found ${albRules.length}`);
  for (const rule of albRules) {
    if (rule.IpProtocol !== 'tcp' || rule.FromPort !== 80 || rule.ToPort !== 80) {
      v.push('ALBSecurityGroup: only tcp/80 may be allowed');
    }
    if (JSON.stringify(rule.SourcePrefixListId) !== JSON.stringify({ 'Fn::GetAtt': ['CloudFrontPrefixList', 'PrefixListId'] })) {
      v.push('ALBSecurityGroup: source must be the CloudFront prefix list ID');
    }
    for (const k of ['CidrIp', 'CidrIpv6', 'SourceSecurityGroupId']) {
      if (k in rule) v.push(`ALBSecurityGroup: unexpected ${k}`);
    }
  }

  // 3. The prefix list ID is resolved at deploy time, not hard-coded.
  const lookup = alb.CloudFrontPrefixList;
  if (!lookup || !String(lookup.Type).startsWith('Custom::')) v.push('CloudFrontPrefixList: custom resource missing');
  else if (JSON.stringify(lookup.Properties?.ServiceToken) !== JSON.stringify({ 'Fn::GetAtt': ['PrefixListLookupFunction', 'Arn'] })) {
    v.push('CloudFrontPrefixList: ServiceToken must be the lookup function');
  }
  if (JSON.stringify(backend).match(/pl-[0-9a-f]{8,}/)) v.push('hard-coded prefix list ID in backend template');

  // 4. Listener default action is a 403 fixed response.
  const listeners = resourcesOfType(backend, 'AWS::ElasticLoadBalancingV2::Listener');
  if (listeners.length !== 1) v.push(`expected 1 listener, found ${listeners.length}`);
  for (const [n, l] of listeners) {
    const acts = asList(l.Properties.DefaultActions);
    if (acts.length !== 1 || acts[0].Type !== 'fixed-response' || String(acts[0].FixedResponseConfig?.StatusCode) !== '403') {
      v.push(`${n}: default action must be a single 403 fixed-response`);
    }
    if (l.Properties.Port !== 80 || l.Properties.Protocol !== 'HTTP') v.push(`${n}: expected HTTP:80 listener`);
  }

  // 5. Exactly one rule forwards to the target group, only on the secret header.
  const rules = resourcesOfType(backend, 'AWS::ElasticLoadBalancingV2::ListenerRule');
  const forwards = rules.filter(([, r]) => asList(r.Properties.Actions).some(
    (a) => a.Type === 'forward' && JSON.stringify(a.TargetGroupArn) === JSON.stringify({ Ref: 'ALBTargetGroup' })));
  if (forwards.length !== 1) v.push(`expected exactly 1 forwarding listener rule, found ${forwards.length}`);
  for (const [n, r] of rules) {
    const conds = asList(r.Properties.Conditions);
    const c = conds[0];
    const value = asList(c?.HttpHeaderConfig?.Values)[0];
    const sub = value?.['Fn::Sub'];
    if (conds.length !== 1 || c.Field !== 'http-header' || c.HttpHeaderConfig?.HttpHeaderName !== HEADER
      || asList(c.HttpHeaderConfig?.Values).length !== 1 || typeof sub !== 'string' || !dynRef('OriginVerifySecret').test(sub)) {
      v.push(`${n}: the only condition must be ${HEADER} equal to the generated secret`);
    }
    if (JSON.stringify(r.Properties.ListenerArn) !== JSON.stringify({ Ref: 'ALBListener' })) v.push(`${n}: must attach to ALBListener`);
  }
  if (listeners.some(([, l]) => asList(l.Properties.DefaultActions).some((a) => a.Type === 'forward'))) {
    v.push('a listener default action forwards to the target group');
  }

  // 6. The secret is generated, never a literal.
  const secrets = resourcesOfType(backend, 'AWS::SecretsManager::Secret');
  if (secrets.length !== 1 || secrets[0][0] !== 'OriginVerifySecret') v.push('expected one OriginVerifySecret');
  const sp = secrets[0]?.[1].Properties ?? {};
  if ('SecretString' in sp) v.push('OriginVerifySecret: literal SecretString');
  const gen = sp.GenerateSecretString;
  if (!gen || gen.GenerateStringKey !== 'token' || !(gen.PasswordLength >= 32)) v.push('OriginVerifySecret: must generate a token of at least 32 characters');
  if (gen && gen.ExcludePunctuation !== true) v.push('OriginVerifySecret: token must be header-safe (ExcludePunctuation)');
  if (Object.values(backend.Parameters ?? {}).some((p) => p.NoEcho || /secret|origin.?verify/i.test(JSON.stringify(p)))) {
    v.push('secret must not be passed as a parameter');
  }

  // 7. The secret value is never output; only its ARN is exported for CloudFront.
  for (const [n, o] of Object.entries(backend.Outputs)) {
    const s = JSON.stringify(o.Value);
    if (/resolve:secretsmanager|GetSecretValue|SecretString/.test(s)) v.push(`Output ${n} exposes the secret value`);
  }
  const arnOut = backend.Outputs.OriginVerifySecretArn;
  if (!arnOut || JSON.stringify(arnOut.Value) !== JSON.stringify({ Ref: 'OriginVerifySecret' })
    || JSON.stringify(arnOut.Export?.Name) !== JSON.stringify({ 'Fn::Sub': '${AWS::StackName}' + ARN_EXPORT_SUFFIX })) {
    v.push('OriginVerifySecretArn output/export missing or wrong');
  }

  // 8. The service waits for the rule; the ECS tasks still only accept the ALB.
  if (!asList(alb.ECSService?.DependsOn).includes('ALBListenerRule')) v.push('ECSService must depend on ALBListenerRule');
  const ecsIngress = asList(alb.ECSSecurityGroup?.Properties?.SecurityGroupIngress);
  if (ecsIngress.length !== 1 || ecsIngress[0].FromPort !== 3001
    || JSON.stringify(ecsIngress[0].SourceSecurityGroupId) !== JSON.stringify({ Ref: 'ALBSecurityGroup' })) {
    v.push('ECSSecurityGroup: must only accept 3001 from the ALB security group');
  }

  // 9. CloudFront: ALB origin sends the same secret header and keeps http-only.
  const dists = resourcesOfType(frontend, 'AWS::CloudFront::Distribution');
  const origins = dists.flatMap(([, d]) => asList(d.Properties.DistributionConfig.Origins));
  const albOrigin = origins.find((o) => o.Id === 'ALBOrigin');
  if (!albOrigin) v.push('CloudFront ALBOrigin missing');
  else {
    if (albOrigin.CustomOriginConfig?.OriginProtocolPolicy !== 'http-only') v.push('ALBOrigin: OriginProtocolPolicy must stay http-only');
    const headers = asList(albOrigin.OriginCustomHeaders);
    if (headers.length !== 1 || headers[0].HeaderName !== HEADER) v.push(`ALBOrigin: must send exactly the ${HEADER} header`);
    const [tmpl, vars] = asList(headers[0]?.HeaderValue?.['Fn::Sub']);
    const imp = vars?.SecretArn?.['Fn::ImportValue'];
    if (typeof tmpl !== 'string' || !dynRef('SecretArn').test(tmpl)) v.push('ALBOrigin: header value must be a Secrets Manager dynamic reference');
    if (JSON.stringify(imp) !== JSON.stringify({ 'Fn::Sub': '${BackendStackName}' + ARN_EXPORT_SUFFIX })) {
      v.push('ALBOrigin: header secret must come from the backend stack export');
    }
  }
  return v;
}

// --- the tests --------------------------------------------------------------
describe('BankIQ+ CloudFormation: ALB reachable only through CloudFront', () => {
  const backend = load('backend.yaml');
  const frontend = load('frontend.yaml');

  it('parses both templates with intrinsic tags', () => {
    expect(backend.Resources.ALBListener.Properties.LoadBalancerArn).toEqual({ Ref: 'ApplicationLoadBalancer' });
    expect(backend.Resources.CloudFrontPrefixList.Properties.ServiceToken).toEqual({ 'Fn::GetAtt': ['PrefixListLookupFunction', 'Arn'] });
    expect(frontend.Resources.CloudFrontDistribution.Type).toBe('AWS::CloudFront::Distribution');
  });

  it('has no violations (aggregate check)', () => {
    expect(originProtectionViolations(backend, frontend)).toEqual([]);
  });

  describe('security groups', () => {
    const everyIngress = Object.values(backend.Resources)
      .filter((r) => r.Type === 'AWS::EC2::SecurityGroup')
      .flatMap((r) => r.Properties.SecurityGroupIngress ?? []);

    it('no ingress rule in either template allows 0.0.0.0/0 or ::/0 on any port', () => {
      for (const t of [backend, frontend]) {
        const text = JSON.stringify(t);
        expect(text).not.toContain('0.0.0.0/0');
        expect(text).not.toContain('::/0');
      }
      expect(everyIngress.length).toBeGreaterThan(0);
      for (const rule of everyIngress) {
        expect(rule.CidrIp).toBeUndefined();
        expect(rule.CidrIpv6).toBeUndefined();
      }
    });

    it('ALB allows TCP 80 only, only from the CloudFront origin-facing prefix list', () => {
      expect(backend.Resources.ALBSecurityGroup.Properties.SecurityGroupIngress).toEqual([
        {
          IpProtocol: 'tcp', FromPort: 80, ToPort: 80,
          SourcePrefixListId: { 'Fn::GetAtt': ['CloudFrontPrefixList', 'PrefixListId'] },
          Description: expect.any(String),
        },
      ]);
    });

    it('nothing allows 443 from anywhere', () => {
      for (const rule of everyIngress) {
        expect([rule.FromPort, rule.ToPort]).not.toContain(443);
      }
    });

    it('ECS tasks still accept only port 3001 from the ALB security group', () => {
      expect(backend.Resources.ECSSecurityGroup.Properties.SecurityGroupIngress).toEqual([
        { IpProtocol: 'tcp', FromPort: 3001, ToPort: 3001, SourceSecurityGroupId: { Ref: 'ALBSecurityGroup' }, Description: expect.any(String) },
      ]);
    });
  });

  describe('prefix list lookup', () => {
    it('resolves the AWS-managed list by name at deploy time (no hard-coded ID)', () => {
      const fn = backend.Resources.PrefixListLookupFunction;
      expect(fn.Type).toBe('AWS::Lambda::Function');
      expect(fn.Properties.Code.ZipFile).toContain(CF_PREFIX_LIST);
      expect(backend.Resources.CloudFrontPrefixList.Type).toBe('Custom::CloudFrontPrefixList');
      expect(JSON.stringify(backend)).not.toMatch(/pl-[0-9a-f]{8,}/);
    });

    it('inline function code is identical to cfn/lambda/cloudfront-prefix-list.js (minus comments)', () => {
      const source = fs.readFileSync(path.join(cfnDir, 'lambda', 'cloudfront-prefix-list.js'), 'utf8')
        .split('\n').filter((l) => !l.startsWith('//')).join('\n').replace(/^\n+/, '');
      expect(backend.Resources.PrefixListLookupFunction.Properties.Code.ZipFile).toBe(source);
    });

    it('inline code fits the 4096-character ZipFile limit', () => {
      expect(backend.Resources.PrefixListLookupFunction.Properties.Code.ZipFile.length).toBeLessThanOrEqual(4096);
    });

    it('lookup role is limited to DescribeManagedPrefixLists plus basic logging', () => {
      const role = backend.Resources.PrefixListLookupRole.Properties;
      expect(role.Policies).toBeUndefined();
      expect(role.ManagedPolicyArns).toContainEqual({ Ref: 'PrefixListLookupPolicy' });
      const stmts = backend.Resources.PrefixListLookupPolicy.Properties.PolicyDocument.Statement;
      expect(stmts).toEqual([{ Effect: 'Allow', Action: 'ec2:DescribeManagedPrefixLists', Resource: '*' }]);
    });
  });

  describe('ALB listener', () => {
    const listener = backend.Resources.ALBListener.Properties;

    it('default action is a 403 fixed response, not a forward', () => {
      expect(listener.DefaultActions).toEqual([
        { Type: 'fixed-response', FixedResponseConfig: { StatusCode: '403', ContentType: 'text/plain', MessageBody: 'Forbidden' } },
      ]);
    });

    it('ALB drops invalid header fields and keeps the long idle timeout', () => {
      expect(backend.Resources.ApplicationLoadBalancer.Properties.LoadBalancerAttributes).toEqual([
        { Key: 'idle_timeout.timeout_seconds', Value: '300' },
        { Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
      ]);
    });

    it('stays an HTTP:80 listener (no HTTPS listener, no WAF added)', () => {
      expect(listener.Port).toBe(80);
      expect(listener.Protocol).toBe('HTTP');
      expect(resourcesOfType(backend, 'AWS::ElasticLoadBalancingV2::Listener')).toHaveLength(1);
      expect(resourcesOfType(backend, 'AWS::WAFv2::WebACL')).toHaveLength(0);
    });

    it('exactly one listener rule forwards to the target group', () => {
      const rules = resourcesOfType(backend, 'AWS::ElasticLoadBalancingV2::ListenerRule');
      expect(rules.map(([n]) => n)).toEqual(['ALBListenerRule']);
      expect(rules[0][1].Properties.Actions).toEqual([{ Type: 'forward', TargetGroupArn: { Ref: 'ALBTargetGroup' } }]);
      expect(rules[0][1].Properties.ListenerArn).toEqual({ Ref: 'ALBListener' });
    });

    it('its only condition is the X-Origin-Verify header equal to the generated secret', () => {
      const [cond, ...rest] = backend.Resources.ALBListenerRule.Properties.Conditions;
      expect(rest).toEqual([]);
      expect(cond.Field).toBe('http-header');
      expect(cond.HttpHeaderConfig.HttpHeaderName).toBe(HEADER);
      expect(cond.HttpHeaderConfig.Values).toEqual([
        { 'Fn::Sub': '{{resolve:secretsmanager:${OriginVerifySecret}:SecretString:token}}' },
      ]);
    });

    it('ECS service waits for the listener rule before registering targets', () => {
      expect(backend.Resources.ECSService.DependsOn).toEqual(['ALBListener', 'ALBListenerRule']);
    });
  });

  describe('origin header secret', () => {
    const secret = backend.Resources.OriginVerifySecret.Properties;

    it('is generated by Secrets Manager, not a literal or a parameter', () => {
      expect(secret.SecretString).toBeUndefined();
      expect(secret.GenerateSecretString).toMatchObject({ GenerateStringKey: 'token', ExcludePunctuation: true });
      expect(secret.GenerateSecretString.PasswordLength).toBeGreaterThanOrEqual(32);
      expect(Object.keys(backend.Parameters).some((p) => /secret|verify|token/i.test(p))).toBe(false);
      expect(Object.values(backend.Parameters).some((p) => p.NoEcho)).toBe(false);
    });

    it('value is not echoed in any output; only the ARN is exported', () => {
      for (const [name, out] of Object.entries(backend.Outputs)) {
        expect(JSON.stringify(out.Value), name).not.toMatch(/resolve:|SecretString|GetSecretValue/);
      }
      expect(backend.Outputs.OriginVerifySecretArn.Value).toEqual({ Ref: 'OriginVerifySecret' });
      expect(backend.Outputs.OriginVerifySecretArn.Export.Name).toEqual({ 'Fn::Sub': '${AWS::StackName}-OriginVerifySecretArn' });
      for (const [name, out] of Object.entries(frontend.Outputs)) {
        expect(JSON.stringify(out.Value), name).not.toMatch(/resolve:|SecretString/);
      }
    });
  });

  describe('CloudFront ALB origin', () => {
    const origins = frontend.Resources.CloudFrontDistribution.Properties.DistributionConfig.Origins;
    const albOrigin = origins.find((o) => o.Id === 'ALBOrigin');

    it('sends X-Origin-Verify with the same secret, read from the backend stack export', () => {
      expect(albOrigin.OriginCustomHeaders).toEqual([
        {
          HeaderName: HEADER,
          HeaderValue: {
            'Fn::Sub': [
              '{{resolve:secretsmanager:${SecretArn}:SecretString:token}}',
              { SecretArn: { 'Fn::ImportValue': { 'Fn::Sub': '${BackendStackName}-OriginVerifySecretArn' } } },
            ],
          },
        },
      ]);
    });

    it('frontend import name matches the backend export name', () => {
      const exportName = backend.Outputs.OriginVerifySecretArn.Export.Name['Fn::Sub'].replace('${AWS::StackName}', '');
      const importName = albOrigin.OriginCustomHeaders[0].HeaderValue['Fn::Sub'][1].SecretArn['Fn::ImportValue']['Fn::Sub']
        .replace('${BackendStackName}', '');
      expect(importName).toBe(exportName);
    });

    it('OriginProtocolPolicy is unchanged (http-only on port 80)', () => {
      expect(albOrigin.CustomOriginConfig).toMatchObject({ HTTPPort: 80, OriginProtocolPolicy: 'http-only' });
    });

    it('the old fixed X-Custom-Header is gone and no header value is a literal', () => {
      expect(JSON.stringify(frontend)).not.toContain('X-Custom-Header');
      for (const o of origins) {
        for (const h of o.OriginCustomHeaders ?? []) expect(typeof h.HeaderValue).not.toBe('string');
      }
    });
  });

  describe('unrelated resources', () => {
    // Resource keys on main before this change, plus the keys this change adds.
    const MAIN_BACKEND = ['ALBSecurityGroup', 'ECSSecurityGroup', 'ApplicationLoadBalancer', 'ALBTargetGroup', 'ALBListener',
      'ECSCluster', 'LogGroup', 'TaskDefinition', 'ECSService'];
    const ADDED_BACKEND = ['OriginVerifySecret', 'PrefixListLookupRole', 'PrefixListLookupPolicy', 'PrefixListLookupFunction',
      'CloudFrontPrefixList', 'ALBListenerRule'];
    const MAIN_FRONTEND = ['CloudFrontOAC', 'FrontendBucketPolicy', 'CloudFrontDistribution'];

    it('backend resource set is main plus exactly the intended additions', () => {
      expect(Object.keys(backend.Resources).sort()).toEqual([...MAIN_BACKEND, ...ADDED_BACKEND].sort());
    });

    it('frontend resource set is unchanged', () => {
      expect(Object.keys(frontend.Resources).sort()).toEqual([...MAIN_FRONTEND].sort());
    });

    it('ALB, target group and task definition keep their main-branch settings', () => {
      const r = backend.Resources;
      expect(r.ApplicationLoadBalancer.Properties).toMatchObject({ Scheme: 'internet-facing', Type: 'application' });
      expect(r.ALBTargetGroup.Properties).toMatchObject({ Port: 3001, Protocol: 'HTTP', HealthCheckPath: '/health' });
      expect(r.ECSService.Properties).toMatchObject({ DesiredCount: 1, LaunchType: 'FARGATE' });
    });

    it('stack parameters and cross-stack outputs used by the deploy scripts are unchanged', () => {
      expect(Object.keys(backend.Parameters)).toEqual(['ProjectName', 'Environment', 'PrerequisitesStackName', 'AgentArn', 'VpcId', 'SubnetIds', 'BackendImageTag']);
      expect(Object.keys(backend.Outputs)).toEqual(expect.arrayContaining(['StackName', 'ALBDnsName', 'ALBUrl', 'ECSClusterName', 'ECSServiceName']));
      expect(Object.keys(frontend.Parameters)).toEqual(['ProjectName', 'PrerequisitesStackName', 'BackendStackName']);
    });
  });

  describe('regression guard (the checker fails on weakened templates)', () => {
    const mutate = (fn) => {
      const b = clone(backend);
      const f = clone(frontend);
      fn(b, f);
      return originProtectionViolations(b, f);
    };

    it('catches 0.0.0.0/0 added back on port 80', () => {
      const v = mutate((b) => { b.Resources.ALBSecurityGroup.Properties.SecurityGroupIngress.push({ IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' }); });
      expect(v).toContain('ALBSecurityGroup: ingress from 0.0.0.0/0');
    });

    it('catches 0.0.0.0/0 on 443 and ::/0', () => {
      const v = mutate((b) => {
        b.Resources.ALBSecurityGroup.Properties.SecurityGroupIngress.push(
          { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0' },
          { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIpv6: '::/0' });
      });
      expect(v).toContain('ALBSecurityGroup: ingress from 0.0.0.0/0');
      expect(v).toContain('ALBSecurityGroup: ingress from ::/0');
    });

    it('catches open ingress added through a standalone rule resource', () => {
      const v = mutate((b) => {
        b.Resources.ExtraIngress = { Type: 'AWS::EC2::SecurityGroupIngress', Properties: { GroupId: { Ref: 'ALBSecurityGroup' }, IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '0.0.0.0/0' } };
      });
      expect(v).toContain('ExtraIngress: ingress from 0.0.0.0/0');
    });

    it('catches a hard-coded prefix list ID or a non-prefix-list source', () => {
      const hard = mutate((b) => { b.Resources.ALBSecurityGroup.Properties.SecurityGroupIngress[0].SourcePrefixListId = 'pl-3b927c52'; });
      expect(hard).toContain('ALBSecurityGroup: source must be the CloudFront prefix list ID');
      const sg = mutate((b) => { b.Resources.ALBSecurityGroup.Properties.SecurityGroupIngress[0].SourceSecurityGroupId = 'sg-123'; });
      expect(sg).toContain('ALBSecurityGroup: unexpected SourceSecurityGroupId');
    });

    it('catches a forwarding default action on the listener', () => {
      const v = mutate((b) => { b.Resources.ALBListener.Properties.DefaultActions = [{ Type: 'forward', TargetGroupArn: { Ref: 'ALBTargetGroup' } }]; });
      expect(v).toContain('ALBListener: default action must be a single 403 fixed-response');
      expect(v).toContain('a listener default action forwards to the target group');
    });

    it('catches a 200 fixed response', () => {
      const v = mutate((b) => { b.Resources.ALBListener.Properties.DefaultActions[0].FixedResponseConfig.StatusCode = '200'; });
      expect(v).toContain('ALBListener: default action must be a single 403 fixed-response');
    });

    it('catches a second forwarding rule or a rule without the header condition', () => {
      const two = mutate((b) => { b.Resources.SecondRule = clone(b.Resources.ALBListenerRule); });
      expect(two).toContain('expected exactly 1 forwarding listener rule, found 2');
      const noCond = mutate((b) => { b.Resources.ALBListenerRule.Properties.Conditions = [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/*'] } }]; });
      expect(noCond).toContain('ALBListenerRule: the only condition must be X-Origin-Verify equal to the generated secret');
    });

    it('catches a literal header value in the listener rule', () => {
      const v = mutate((b) => { b.Resources.ALBListenerRule.Properties.Conditions[0].HttpHeaderConfig.Values = ['hunter2']; });
      expect(v).toContain('ALBListenerRule: the only condition must be X-Origin-Verify equal to the generated secret');
    });

    it('catches a literal or non-generated secret, and a secret echoed in outputs', () => {
      const lit = mutate((b) => { b.Resources.OriginVerifySecret.Properties.SecretString = 'abc'; });
      expect(lit).toContain('OriginVerifySecret: literal SecretString');
      const short = mutate((b) => { b.Resources.OriginVerifySecret.Properties.GenerateSecretString.PasswordLength = 8; });
      expect(short).toContain('OriginVerifySecret: must generate a token of at least 32 characters');
      const out = mutate((b) => {
        b.Outputs.Leak = { Value: { 'Fn::Sub': '{{resolve:secretsmanager:${OriginVerifySecret}:SecretString:token}}' } };
      });
      expect(out).toContain('Output Leak exposes the secret value');
      const param = mutate((b) => { b.Parameters.OriginVerifyToken = { Type: 'String', NoEcho: true }; });
      expect(param).toContain('secret must not be passed as a parameter');
    });

    it('catches CloudFront dropping or hard-coding the header, or changing the protocol policy', () => {
      const dropped = mutate((_, f) => { delete f.Resources.CloudFrontDistribution.Properties.DistributionConfig.Origins[1].OriginCustomHeaders; });
      expect(dropped).toContain('ALBOrigin: must send exactly the X-Origin-Verify header');
      const literal = mutate((_, f) => { f.Resources.CloudFrontDistribution.Properties.DistributionConfig.Origins[1].OriginCustomHeaders[0].HeaderValue = 'bankiq-backend'; });
      expect(literal).toContain('ALBOrigin: header value must be a Secrets Manager dynamic reference');
      const policy = mutate((_, f) => { f.Resources.CloudFrontDistribution.Properties.DistributionConfig.Origins[1].CustomOriginConfig.OriginProtocolPolicy = 'match-viewer'; });
      expect(policy).toContain('ALBOrigin: OriginProtocolPolicy must stay http-only');
    });

    it('catches the ECS service no longer waiting for the rule, and ECS tasks opened to the internet', () => {
      const dep = mutate((b) => { b.Resources.ECSService.DependsOn = 'ALBListener'; });
      expect(dep).toContain('ECSService must depend on ALBListenerRule');
      const ecs = mutate((b) => { b.Resources.ECSSecurityGroup.Properties.SecurityGroupIngress[0].CidrIp = '0.0.0.0/0'; });
      expect(ecs).toContain('ECSSecurityGroup: ingress from 0.0.0.0/0');
    });
  });
});
