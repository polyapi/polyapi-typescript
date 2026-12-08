const set = require('lodash/set');
const { loadQnats, isShuttingDown } = require('../qnats');

const headerValue = (headers, name) => {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
  return key ? headers[key] : undefined;
};

// The gateway stores the request content-type on the event. A stream has no
// detectable type; everything else matches qnats publish.
const eventContentType = (payload) => {
  if (payload && typeof payload.pipe === 'function') return undefined;
  if (Buffer.isBuffer(payload) || payload instanceof Uint8Array) return 'application/octet-stream';
  if (typeof payload === 'string') {
    const trimmed = payload.trimStart();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'application/json';
    if (trimmed.startsWith('<')) return 'application/xml';
    return 'text/plain';
  }
  if (payload !== null && typeof payload === 'object') return 'application/json';
  return undefined;
};

class QueueQnats {
  constructor(id, path, streamId, queueId, ordered, compress, checksum, durability, serverFunctionId, clientId, polyCustom) {
    this.id = id;
    this.path = path;
    this.streamId = streamId;
    this.queueId = queueId;
    this.ordered = ordered;
    this.compress = compress;
    this.checksum = checksum;
    this.durability = durability;
    this.serverFunctionId = serverFunctionId;
    this.clientId = clientId;
    this.polyCustom = polyCustom;
    this.subscription = null;
  }

  requestHeaders(headers) {
    const requestHeaders = { ...(headers || {}) };
    if (this.polyCustom && this.polyCustom.executionId) {
      requestHeaders['x-poly-execution-id'] = this.polyCustom.executionId;
    }
    return requestHeaders;
  }

  async publish(payload, headers) {
    if (isShuttingDown()) throw new Error(`Cannot publish to queue: Container is shutting down.`);
    // Attached functions are woken by POST /queues/:id/events, not by a NATS publish.
    // Because gateway enforces access controls AND handles routing to SFX
    if (this.serverFunctionId) return this.publishThroughApi(payload, headers);
    const { queueProducer } = loadQnats();
    return queueProducer.events.publish(this.streamId, this.queueId, payload, {
      headers,
      compress: this.compress,
      checksum: this.checksum,
      durability: this.durability,
    });
  }

  async publishThroughApi(payload, headers) {
    const { http, scrubKeys } = require('../http');
    const requestHeaders = this.requestHeaders(headers);
    if (!headerValue(requestHeaders, 'content-type')) {
      const contentType = eventContentType(payload);
      if (contentType) requestHeaders['content-type'] = contentType;
    }
    const { data } = await http.post(
      `/queues/${this.id}/events?clientId=${this.clientId}`,
      payload,
      { headers: requestHeaders },
    ).catch(scrubKeys);
    return { eventId: data && data.id };
  }

  list(pagination, fromDLQ) {
    if (isShuttingDown()) throw new Error(`Cannot list queue events: Container is shutting down.`);
    const { queueProducer } = loadQnats();
    return queueProducer.events.list(this.streamId, this.queueId, pagination, fromDLQ);
  }

  get(eventId, fromDLQ) {
    if (isShuttingDown()) throw new Error(`Cannot get queue event: Container is shutting down.`);
    const { queueProducer } = loadQnats();
    return queueProducer.events.get(this.streamId, this.queueId, eventId, fromDLQ);
  }

  delete(eventId) {
    if (isShuttingDown()) throw new Error(`Cannot delete queue event: Container is shutting down.`);
    const { queueProducer } = loadQnats();
    return queueProducer.events.delete(this.streamId, this.queueId, eventId);
  }

  deleteAll() {
    if (isShuttingDown()) throw new Error(`Cannot delete all queue events: Container is shutting down.`);
    const { queueProducer } = loadQnats();
    return queueProducer.events.deleteAll(this.streamId, this.queueId);
  }

  skip(eventId) {
    if (isShuttingDown()) throw new Error(`Cannot skip queue event: Container is shutting down.`);
    const { queueProducer } = loadQnats();
    return queueProducer.events.skip(this.streamId, this.queueId, eventId);
  }

  async retry(eventId, fromDLQ) {
    if (isShuttingDown()) throw new Error(`Cannot retry queue event: Container is shutting down.`);
    if (this.serverFunctionId) {
      const { http, scrubKeys } = require('../http');
      const collection = fromDLQ ? 'dlq' : 'events';
      await http.post(
        `/queues/${this.id}/${collection}/${eventId}/retry?clientId=${this.clientId}`,
        undefined,
        { headers: this.requestHeaders() },
      ).catch(scrubKeys);
      return;
    }
    const { queueProducer } = loadQnats();
    return queueProducer.events.retry(this.streamId, this.queueId, eventId, fromDLQ);
  }

  subscribe(handler, concurrency) {
    if (isShuttingDown()) throw new Error(`Cannot subscribe to queue events: Container is shutting down.`);
    const { queueConsumer } = loadQnats();
    return queueConsumer.subscribe(this.streamId, this.queueId, handler, concurrency).then(subscription => {
      this.subscription = subscription;
      return subscription;
    });
  }

  async next() {
    if (isShuttingDown()) throw new Error(`Cannot get next event from queue: Container is shutting down.`);
    const { queueConsumer } = loadQnats();
    return queueConsumer.next(this.streamId, this.queueId);
  }

  async drain(handler, concurrency) {
    if (isShuttingDown()) throw new Error(`Cannot drain queue events: Container is shutting down.`);
    const { queueConsumer } = loadQnats();
    return queueConsumer.drainAll(this.streamId, this.queueId, handler, concurrency);
  }

  status() {
    if (isShuttingDown()) throw new Error(`Cannot check queue status: Container is shutting down.`);
    const { queueProducer } = loadQnats();
    return queueProducer.queues.status(this.streamId, this.queueId);
  }
}

const build = (clientId, polyCustom) => {
  const { queues } = require('./queues');
  return queues.reduce(
    (acc, [path, id, streamId, queueId, ordered, compress, checksum, durability, serverFunctionId]) =>
      set(acc, path, new QueueQnats(id, path, streamId, queueId, ordered, compress, checksum, durability, serverFunctionId, clientId, polyCustom)),
    {},
  );
};

module.exports = build;
module.exports.QueueQnats = QueueQnats;