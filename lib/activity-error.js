'use strict';

function activityError(code) {
  const error = new Error('Unavailable');
  error.code = code;
  return error;
}

module.exports = { activityError };
