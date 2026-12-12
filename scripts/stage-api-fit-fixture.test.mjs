import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sizingDnsAnswer, verifyOfflineConnector } from './stage-api-fit-fixture.mjs';

function question(type, name) {
  const labels = name.split('.').flatMap(part => [part.length, ...Buffer.from(part)]);
  return Buffer.from([12, 34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, type, 0, 1]);
}

function records(query, answer) {
  assert.equal(answer.readUInt16BE(0), query.readUInt16BE(0));
  assert.deepEqual(answer.subarray(12, query.length), query.subarray(12));
  const data = [];
  let offset = query.length;
  for (let n = 0; n < answer.readUInt16BE(6); n++) {
    const size = answer.readUInt16BE(offset + 10);
    data.push(answer.subarray(offset + 12, offset + 12 + size));
    offset += 12 + size;
  }
  assert.equal(offset, answer.length);
  return data;
}

test('fixture SRV discovery yields two regions, both bound exclusively to loopback', () => {
  const query = question(33, '_v2-origintunneld._tcp.argotunnel.com');
  const regions = records(query, sizingDnsAnswer(query));
  assert.equal(regions.length, 2);
  const ips = [];
  for (const region of regions) {
    assert.equal(region.readUInt16BE(4), 7844);
    const labels = [];
    for (let offset = 6; region[offset] > 0;) {
      const size = region[offset++];
      labels.push(region.toString('ascii', offset, offset + size));
      offset += size;
    }
    const name = labels.join('.');
    assert.match(name, /^[a-z-]+\.invalid$/);
    const lookup = question(1, name);
    for (const value of records(lookup, sizingDnsAnswer(lookup))) {
      assert.equal(value.length, 4);
      ips.push(Array.from(value).join('.'));
    }
    const ipv6 = question(28, name);
    assert.deepEqual(records(ipv6, sizingDnsAnswer(ipv6)), []);
  }
  assert.deepEqual(ips.sort(), ['127.0.0.2', '127.0.0.3', '127.0.0.4', '127.0.0.5']);
});

test('unknown provider and malformed DNS queries cannot produce an external address', () => {
  for (const [type, host] of [[1, 'api.workos.com'], [1, 'api.postmarkapp.com'], [33, '_tcp.other.test']]) {
    const query = question(type, host);
    const answer = sizingDnsAnswer(query);
    assert.equal(answer.readUInt16BE(2) & 15, 3);
    assert.deepEqual(records(query, answer), []);
  }
  assert.equal(sizingDnsAnswer(Buffer.alloc(16)), null);
  assert.equal(sizingDnsAnswer(question(1, 'api.workos.com').subarray(0, -2)), null);
});

test('connector must be alive, unregistered and forwarding no traffic', () => {
  const disconnected = { status: 503, readyConnections: 0 };
  const metrics = 'cloudflared_tunnel_ha_connections 1\ncloudflared_tunnel_total_requests 0\ngo_goroutines 20\n';
  assert.doesNotThrow(() => verifyOfflineConnector(disconnected, metrics));
  assert.doesNotThrow(() => verifyOfflineConnector(JSON.stringify(disconnected), metrics));
  assert.throws(() => verifyOfflineConnector({ ...disconnected, status: 200 }, metrics), /unready/);
  assert.throws(() => verifyOfflineConnector({ ...disconnected, readyConnections: 1 }, metrics), /registered/);
  assert.throws(() => verifyOfflineConnector(disconnected, metrics.replace('go_goroutines 20', '')), /running/);
  assert.throws(() => verifyOfflineConnector(disconnected, metrics.replace('cloudflared_tunnel_total_requests 0', '')), /forward/);
  assert.throws(() => verifyOfflineConnector(disconnected,
    'cloudflared_tunnel_total_requests{region="a"} 0\ncloudflared_tunnel_total_requests{region="b"} 1\ngo_goroutines 20\n'),
  /forward/);
});
