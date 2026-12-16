// CloudFormation custom resource: look up the ID of the AWS-managed CloudFront
// origin-facing prefix list in the stack's Region. The ID differs per Region,
// so the template resolves it at deploy time instead of hard-coding it.
//
// This file is the source of truth. backend.yaml carries an identical copy as
// the function's inline ZipFile; backend/cfn-templates.test.js fails if the
// two drift apart.
const https = require('https');
const NAME = 'com.amazonaws.global.cloudfront.origin-facing';

exports.send = (event, status, reason, data, id, httpsLib = https) =>
  new Promise((resolve, reject) => {
    const body = JSON.stringify({
      Status: status, Reason: reason, PhysicalResourceId: id, StackId: event.StackId,
      RequestId: event.RequestId, LogicalResourceId: event.LogicalResourceId, Data: data,
    });
    const u = new URL(event.ResponseURL);
    const req = httpsLib.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'PUT',
      headers: { 'content-type': '', 'content-length': Buffer.byteLength(body) },
    }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end(body);
  });

exports.run = async (event, describe, send) => {
  const id = event.PhysicalResourceId || 'cloudfront-origin-facing-prefix-list';
  try {
    if (event.RequestType === 'Delete') return await send(event, 'SUCCESS', 'deleted', {}, id);
    const out = await describe({ Filters: [{ Name: 'prefix-list-name', Values: [NAME] }] });
    const found = (out.PrefixLists || [])[0];
    if (!found) return await send(event, 'FAILED', `Prefix list ${NAME} not found in this Region`, {}, id);
    return await send(event, 'SUCCESS', 'ok', { PrefixListId: found.PrefixListId }, id);
  } catch (e) {
    try {
      return await send(event, 'FAILED', String(e.message || e), {}, id);
    } catch (e2) {
      console.error(e2.message);
    }
  }
};

exports.handler = async (event) => {
  const { EC2Client, DescribeManagedPrefixListsCommand } = require('@aws-sdk/client-ec2');
  const ec2 = new EC2Client({});
  return exports.run(event, (p) => ec2.send(new DescribeManagedPrefixListsCommand(p)), exports.send);
};
