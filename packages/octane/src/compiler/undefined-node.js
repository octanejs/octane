import { builders as b } from '@tsrx/core';

// Origin stamping mutates both the unary expression and its literal.
export const undefinedNode = () => b.unary('void', b.literal(0));
