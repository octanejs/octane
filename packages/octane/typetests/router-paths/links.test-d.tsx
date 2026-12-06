// The generated routeTree.gen.ts registers its paths, so `Link`, `navigate`
// and `preloadRoute` accept only the hrefs those routes match. This program
// holds the registration on its own: it would narrow every other test's links.
import { createRouter, Link, type Href, type HrefOf } from 'octane/router';
import { routeTree } from './routeTree.gen.ts';

const router = createRouter({ routes: routeTree });

router.navigate('/');
router.navigate('/posts');
router.navigate('/posts/42');
router.navigate('/posts/42?tab=comments#top');
router.navigate('/login');
router.navigate('/files/a/b.txt');
router.navigate('/about');
router.navigate('/fr/about');
router.navigate('./sibling');
router.navigate('?page=2');
router.preloadRoute('/posts/7');
// @ts-expect-error: no route matches it
router.navigate('/nope');
// @ts-expect-error: a pathless layout adds no segment to the URL
router.navigate('/_auth/login');
// @ts-expect-error: no route matches it
router.preloadRoute('/post/7');

export const links = (
	<nav>
		<Link to="/posts/1">{'One'}</Link>
		{/* @ts-expect-error: no route matches it */}
		<Link to="/missing">{'Missing'}</Link>
	</nav>
);

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
export const param: Equal<HrefOf<'/posts/$id'>, `/posts/${string}`> = true;
export const optional: Equal<HrefOf<'/{-$lang}/about'>, '/about' | `/${string}/about`> = true;
export const login: Href = '/login';
