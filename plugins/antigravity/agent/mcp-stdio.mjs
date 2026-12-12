// Whether the line has been written out to agy.
export const emit = value => new Promise(resolve => process.stdout.write(JSON.stringify(value) + '\n', error => resolve(!error)));
