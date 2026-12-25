#!/usr/bin/env node
import { runCli } from './run-cli'

const packagePath = new URL('../package.json', import.meta.url)
runCli(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr, packagePath }).then(
  (exitCode) => {
    process.exitCode = exitCode
  },
)
