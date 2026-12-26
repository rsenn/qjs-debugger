const o = { a: 1, s: 'hi', n: null, arr: [1, '2', { d: [3] }], p: { x: { y: { z: 1 } } }, f() {}, g: x => x + 1, ta: new Uint8Array(3), big: new Uint8Array(1 << 20), m: new Map(), e: {}, bare: Object.create(null), filled: Object.assign(Object.create(null), { k: 1 }), err: new Error('boom') };
o.self = o;
o;
