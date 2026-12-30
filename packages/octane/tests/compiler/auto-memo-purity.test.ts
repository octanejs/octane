import { compile } from 'octane/compiler';
import { expect, it } from 'vitest';

function memoExports(source: string) {
	return compile(source, 'auto-memo-purity.tsrx', {
		mode: 'client',
		dev: false,
		hmr: false,
		autoMemo: true,
	}).compilerMemoExports;
}

it('withholds memo proofs from every ancestor of a mutable leaf declared last', () => {
	const exports = memoExports(`
		let label = 'before';
		export function changeLabel() { label = 'after'; }
		export function Outer() @{ <section><Middle /></section> }
		export function Pure() @{ <p>fixed</p> }
		export function Middle() @{ <div><Inner /></div> }
		export function Inner() @{ <div><Leaf /></div> }
		function Leaf() @{ <span>{label as string}</span> }
	`);
	expect(exports).toEqual(['Pure']);
});

it('preserves memo proofs for mutually recursive components and their caller', () => {
	const exports = memoExports(`
		export function Top() @{ <section><A /></section> }
		export function A() @{ <div><B /></div> }
		export function B() @{ <div><A /></div> }
	`);
	expect(exports).toEqual(['Top', 'A', 'B']);
});

it('withholds memo proofs only from the cycle that reaches a mutable leaf', () => {
	const exports = memoExports(`
		let label = 'before';
		export function changeLabel() { label = 'after'; }
		export function A() @{ <div><B /></div> }
		export function B() @{ <div><A /><Leaf /></div> }
		export function C() @{ <div><D /></div> }
		export function D() @{ <div><C /></div> }
		function Leaf() @{ <span>{label as string}</span> }
	`);
	expect(exports).toEqual(['C', 'D']);
});

it('preserves safe callers of an imported component when another caller also renders a mutable subtree', () => {
	const exports = memoExports(`
		import { Card } from './card';
		let label = 'before';
		export function changeLabel() { label = 'after'; }
		export function P() @{ <div><X /><Y /></div> }
		export function Safe() @{ <section><X /></section> }
		export function X() @{ <div><Card /></div> }
		export function Y() @{ <div><Leaf /></div> }
		function Leaf() @{ <span>{label as string}</span> }
	`);
	expect(exports).toEqual(['Safe', 'X']);
});
