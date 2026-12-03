// The process dies as finish prints its summary: after the result is judged, before anyone saw it.
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  if (String(chunk).includes('"teardownErrors"')) {
    process.stderr.write("fixture: finish lost before its summary\n");
    process.exit(1);
  }
  return write(chunk, ...rest);
};
