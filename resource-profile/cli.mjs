#!/usr/bin/env node
import { compileProfileFile } from './compiler.mjs';

const [source, output] = process.argv.slice(2);
if (!source || !output || process.argv.length !== 4) {
  console.error('Usage: portloom-profile PROFILE_FILE OUTPUT_DIRECTORY');
  process.exitCode = 1;
} else {
  try {
    await compileProfileFile(source, output);
    console.log(`Compiled profile to ${output}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
