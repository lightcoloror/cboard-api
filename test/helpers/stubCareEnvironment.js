'use strict';

const fs = require('fs');
const path = require('path');

module.exports = function stubCareEnvironment(scripts) {
  // Stub field lookup on the fixture copy only. Each nested Git Bash
  // startup otherwise counts against the initialization guard's deadline.
  fs.appendFileSync(path.join(scripts, 'docker-runtime.sh'), `
read_deployment_value() {
  [[ "$1" == "$FAKE_ENV" ]] || return 2
  local key value
  while IFS='=' read -r key value; do
    if [[ "$key" == "$2" ]]; then
      printf '%s' "$value"
      return 0
    fi
  done < "$1"
  return 2
}
`);
};
