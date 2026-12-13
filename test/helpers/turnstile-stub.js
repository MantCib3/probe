'use strict';

const { EventEmitter } = require('node:events');
const https = require('node:https');

https.request = (options, callback) => {
  if (options.hostname !== 'challenges.cloudflare.com') throw new Error('unexpected HTTPS request');
  const request = new EventEmitter();
  let body = '';
  request.write = chunk => { body += chunk; };
  request.setTimeout = () => request;
  request.destroy = () => {};
  request.end = () => {
    const token = new URLSearchParams(body).get('response');
    const respond = () => process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      callback(response);
      const result = { success: token !== 'bad', hostname: 'fixture.example' };
      if (token !== 'no-action') result.action = token === 'wrong-action' ? 'scan' : 'aux';
      response.emit('data', JSON.stringify(result));
      response.emit('end');
    });
    if (token === 'slow') {
      process.once('message', respond);
      process.send('verification-started');
    } else {
      respond();
    }
  };
  return request;
};
