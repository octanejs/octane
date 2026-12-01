// The route matcher (RFC #3001 section 3.2), in TanStack Router path syntax:
//
//   /blog          static segment
//   /blog/$slug    required parameter
//   /{-$lang}/help optional parameter
//   /docs/$        splat: the rest of the path, as params._splat
//
// Ranking, at every depth: static > required param > optional param > splat,
// with backtracking, so /blog/new beats /blog/$slug and a dead end under a
// static branch falls back to a parameter branch. An absent optional param is
// left out of params; an empty splat is `_splat: ''`. Matching walks the
// pathname by index and allocates only the segment strings it captures and the
// params record of a hit. benchmarks/router-data/trie times it.

interface TrieNode<T> {
	static: Map<string, TrieNode<T>> | null;
	param: TrieNode<T> | null;
	paramName: string;
	optional: TrieNode<T> | null;
	optionalName: string;
	splat: Leaf<T> | null;
	leaf: Leaf<T> | null;
}

interface Leaf<T> {
	readonly value: T;
	readonly names: readonly string[];
}

export interface TrieMatch<T> {
	readonly value: T;
	readonly params: Record<string, string>;
}

function node<T>(): TrieNode<T> {
	return {
		static: null,
		param: null,
		paramName: '',
		optional: null,
		optionalName: '',
		splat: null,
		leaf: null,
	};
}

/** Compiles `[path, value]` entries into a matcher. Throws on duplicate or conflicting paths. */
export function createTrie<T>(
	entries: Iterable<readonly [string, T]>,
): (pathname: string) => TrieMatch<T> | null {
	const root = node<T>();
	for (const [path, value] of entries) {
		const names: string[] = [];
		const segments = path.split('/').filter(Boolean);
		let n = root;
		for (let i = 0; i < segments.length; i++) {
			const s = segments[i];
			if (s === '$') {
				if (i !== segments.length - 1)
					throw new Error(`octane/router: splat must be last in ${path}`);
				if (n.splat) throw new Error(`octane/router: duplicate route ${path}`);
				names.push('_splat');
				n.splat = { value, names };
				break;
			}
			if (s.startsWith('{-$') && s.endsWith('}')) {
				const name = s.slice(3, -1);
				if (n.optional && n.optionalName !== name)
					throw new Error(`octane/router: conflicting optional names at ${path}`);
				n.optionalName = name;
				names.push(name);
				n = n.optional ??= node();
			} else if (s.startsWith('$')) {
				const name = s.slice(1);
				if (n.param && n.paramName !== name)
					throw new Error(`octane/router: conflicting param names at ${path}`);
				n.paramName = name;
				names.push(name);
				n = n.param ??= node();
			} else {
				const map = (n.static ??= new Map());
				let next = map.get(s);
				if (!next) map.set(s, (next = node()));
				n = next;
			}
		}
		if (segments.at(-1) === '$') continue;
		if (n.leaf) throw new Error(`octane/router: duplicate route ${path}`);
		n.leaf = { value, names };
	}

	const values: (string | undefined)[] = [];

	function walk(n: TrieNode<T>, path: string, at: number, depth: number): Leaf<T> | null {
		while (at < path.length && path.charCodeAt(at) === 47) at++;
		if (at >= path.length) {
			if (n.leaf) return n.leaf;
			// Trailing optionals match empty.
			if (n.optional) {
				values[depth] = undefined;
				const hit = walk(n.optional, path, at, depth + 1);
				if (hit) return hit;
			}
			// A splat matches an empty rest: /docs/$ matches /docs and /docs/.
			if (n.splat) {
				values[depth] = '';
				return n.splat;
			}
			return null;
		}
		let end = path.indexOf('/', at);
		if (end === -1) end = path.length;
		if (n.static) {
			const next = n.static.get(path.slice(at, end));
			if (next) {
				const hit = walk(next, path, end, depth);
				if (hit) return hit;
			}
		}
		if (n.param) {
			values[depth] = path.slice(at, end);
			const hit = walk(n.param, path, end, depth + 1);
			if (hit) return hit;
		}
		if (n.optional) {
			values[depth] = path.slice(at, end);
			let hit = walk(n.optional, path, end, depth + 1);
			if (hit) return hit;
			values[depth] = undefined;
			hit = walk(n.optional, path, at, depth + 1);
			if (hit) return hit;
		}
		if (n.splat) {
			values[depth] = path.slice(at);
			return n.splat;
		}
		return null;
	}

	return (pathname) => {
		const leaf = walk(root, pathname, 0, 0);
		if (!leaf) return null;
		const params: Record<string, string> = {};
		for (let i = 0; i < leaf.names.length; i++) {
			const value = values[i];
			// An absent optional param is left out, as in TanStack Router.
			if (value === undefined) continue;
			if (value.indexOf('%') === -1) params[leaf.names[i]] = value;
			else {
				// A malformed escape matches nothing, so the URL renders not-found.
				try {
					params[leaf.names[i]] = decodeURIComponent(value);
				} catch {
					return null;
				}
			}
		}
		return { value: leaf.value, params };
	};
}
