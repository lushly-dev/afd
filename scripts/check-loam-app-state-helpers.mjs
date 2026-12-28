/**
 * Pure AST predicates and expression helpers for `scripts/check-loam-app-state-ast.mjs` (#6110).
 */
import ts from '@typescript/typescript6';

export const VALID_KINDS = new Set([
	'mutable-binding',
	'mutated-const',
	'exported-mutable-collection',
	'stateful-init',
	'mutable-static',
	'global-write',
]);

export const MUTABLE_COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet']);
export const READONLY_COLLECTION_TYPES = new Set(['ReadonlyMap', 'ReadonlySet']);
export const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'self']);

const PURE_CONSTRUCTORS = new Set(['TextEncoder', 'TextDecoder', 'URL']);
const PURE_INTL_CONSTRUCTORS = new Set([
	'Collator',
	'DateTimeFormat',
	'ListFormat',
	'NumberFormat',
	'PluralRules',
	'RelativeTimeFormat',
	'Segmenter',
]);
const PURE_CALLS = new Set(['String', 'Number', 'Boolean', 'BigInt', 'Symbol', 'defineApp']);

export const MUTATING_METHODS = new Set([
	'set',
	'add',
	'delete',
	'clear',
	'push',
	'pop',
	'shift',
	'unshift',
	'splice',
	'sort',
	'reverse',
	'fill',
	'copyWithin',
]);

export const OBJECT_MUTATORS = new Set([
	'assign',
	'defineProperty',
	'defineProperties',
	'setPrototypeOf',
]);

export const REFLECT_MUTATORS = new Set(['set', 'deleteProperty', 'defineProperty']);

export function lineOf(sf, node) {
	return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

export function unwrapExpr(node) {
	let current = node;
	while (current) {
		if (
			ts.isParenthesizedExpression(current) ||
			ts.isAsExpression(current) ||
			ts.isTypeAssertionExpression(current) ||
			ts.isNonNullExpression(current) ||
			ts.isSatisfiesExpression(current)
		) {
			current = current.expression;
			continue;
		}
		break;
	}
	return current;
}

export function collectBindingNames(bindingName, out) {
	if (ts.isIdentifier(bindingName)) {
		out.push(bindingName);
	} else if (ts.isObjectBindingPattern(bindingName) || ts.isArrayBindingPattern(bindingName)) {
		for (const el of bindingName.elements) {
			if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
		}
	}
}

export function rootAccess(node) {
	let current = unwrapExpr(node);
	let hasMember = false;
	let firstProp;
	while (current) {
		if (ts.isPropertyAccessExpression(current)) {
			hasMember = true;
			firstProp = current.name.text;
			current = unwrapExpr(current.expression);
		} else if (ts.isElementAccessExpression(current)) {
			hasMember = true;
			firstProp =
				current.argumentExpression && ts.isStringLiteralLike(current.argumentExpression)
					? current.argumentExpression.text
					: '[computed]';
			current = unwrapExpr(current.expression);
		} else {
			break;
		}
	}
	return { root: current, hasMember, firstProp };
}

export function isAssignmentOp(kind) {
	return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

export function hasModifier(node, syntaxKind) {
	return Boolean(node.modifiers?.some((m) => m.kind === syntaxKind));
}

export function methodNameOf(callee) {
	if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
	if (
		ts.isElementAccessExpression(callee) &&
		callee.argumentExpression &&
		ts.isStringLiteralLike(callee.argumentExpression)
	) {
		return callee.argumentExpression.text;
	}
	return null;
}

export function isMutableCollectionInit(init) {
	if (!init) return false;
	const expr = unwrapExpr(init);
	return (
		ts.isNewExpression(expr) &&
		ts.isIdentifier(expr.expression) &&
		MUTABLE_COLLECTIONS.has(expr.expression.text)
	);
}

export function isEmptyMutableCollectionInit(init) {
	if (!isMutableCollectionInit(init)) return false;
	const expr = unwrapExpr(init);
	return !expr.arguments || expr.arguments.length === 0;
}

export function isReadonlyType(typeNode) {
	if (!typeNode) return false;
	if (ts.isTypeOperatorNode(typeNode) && typeNode.operator === ts.SyntaxKind.ReadonlyKeyword) {
		return true;
	}
	if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
		const name = typeNode.typeName.text;
		return READONLY_COLLECTION_TYPES.has(name) || name === 'Readonly' || name === 'ReadonlyArray';
	}
	return false;
}

export function isReadonlyCollectionType(typeNode) {
	if (!typeNode) return false;
	return (
		ts.isTypeReferenceNode(typeNode) &&
		ts.isIdentifier(typeNode.typeName) &&
		READONLY_COLLECTION_TYPES.has(typeNode.typeName.text)
	);
}

export function isPrimitiveType(typeNode) {
	if (!typeNode) return false;
	switch (typeNode.kind) {
		case ts.SyntaxKind.NumberKeyword:
		case ts.SyntaxKind.StringKeyword:
		case ts.SyntaxKind.BooleanKeyword:
		case ts.SyntaxKind.BigIntKeyword:
		case ts.SyntaxKind.SymbolKeyword:
		case ts.SyntaxKind.VoidKeyword:
		case ts.SyntaxKind.UndefinedKeyword:
		case ts.SyntaxKind.NullKeyword:
			return true;
		default:
			return false;
	}
}

export function isAsConstExpr(init) {
	if (!init) return false;
	return (
		ts.isAsExpression(init) &&
		ts.isTypeReferenceNode(init.type) &&
		ts.isIdentifier(init.type.typeName) &&
		init.type.typeName.text === 'const'
	);
}

export function isEmptyMutableLiteral(init, typeNode) {
	if (!init || isAsConstExpr(init) || isReadonlyType(typeNode)) return false;
	const expr = unwrapExpr(init);
	if (ts.isArrayLiteralExpression(expr) && expr.elements.length === 0) return true;
	if (ts.isObjectLiteralExpression(expr) && expr.properties.length === 0) return true;
	return false;
}

export function isStatelessNewExpr(expr) {
	if (ts.isIdentifier(expr.expression)) {
		const name = expr.expression.text;
		if (PURE_CONSTRUCTORS.has(name)) return true;
		if (name === 'RegExp') {
			const flagsArg = expr.arguments?.[1];
			if (!flagsArg) return true;
			if (ts.isStringLiteralLike(flagsArg)) return !/[gy]/.test(flagsArg.text);
			return false;
		}
		return false;
	}
	return (
		ts.isPropertyAccessExpression(expr.expression) &&
		ts.isIdentifier(expr.expression.expression) &&
		expr.expression.expression.text === 'Intl' &&
		PURE_INTL_CONSTRUCTORS.has(expr.expression.name.text)
	);
}

export function isPureCallExpr(expr, pureLocalHelpers) {
	const callee = unwrapExpr(expr.expression);
	if (ts.isIdentifier(callee)) {
		return PURE_CALLS.has(callee.text) || pureLocalHelpers.has(callee.text);
	}
	if (ts.isPropertyAccessExpression(callee)) {
		const obj = unwrapExpr(callee.expression);
		const prop = callee.name.text;
		if (ts.isIdentifier(obj)) {
			if (obj.text === 'Math') return true;
			if (obj.text === 'Object' && prop === 'freeze') return true;
			if (obj.text === 'Symbol' && prop === 'for') return true;
		}
	}
	return false;
}

export function iifeBodyOf(init) {
	if (!init) return null;
	let expr = unwrapExpr(init);
	if (ts.isAwaitExpression(expr)) expr = unwrapExpr(expr.expression);
	if (!ts.isCallExpression(expr)) return null;
	const callee = unwrapExpr(expr.expression);
	if ((ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) && ts.isBlock(callee.body)) {
		return callee.body;
	}
	return null;
}

/** Collects `let`/`var`, mutable collections, and mutated `const` locals inside an IIFE body. */
export function iifeHasMutableState(block) {
	const constLocals = new Set();
	let found = false;

	function collectDecls(node) {
		if (
			found ||
			ts.isFunctionDeclaration(node) ||
			ts.isFunctionExpression(node) ||
			ts.isArrowFunction(node) ||
			ts.isClassDeclaration(node) ||
			ts.isClassExpression(node)
		) {
			return;
		}
		if (ts.isVariableStatement(node)) {
			const flags = node.declarationList.flags;
			if (!(flags & ts.NodeFlags.Const)) {
				found = true;
				return;
			}
			for (const decl of node.declarationList.declarations) {
				if (isMutableCollectionInit(decl.initializer) && !isReadonlyCollectionType(decl.type)) {
					found = true;
					return;
				}
				const names = [];
				collectBindingNames(decl.name, names);
				for (const id of names) constLocals.add(id.text);
			}
		}
		ts.forEachChild(node, collectDecls);
	}
	for (const stmt of block.statements) collectDecls(stmt);
	if (found || constLocals.size === 0) return found;

	function findMutation(node) {
		if (found) return;
		if (ts.isBinaryExpression(node) && isAssignmentOp(node.operatorToken.kind)) {
			const { root, hasMember } = rootAccess(node.left);
			if (hasMember && root && ts.isIdentifier(root) && constLocals.has(root.text)) {
				found = true;
				return;
			}
		} else if (ts.isCallExpression(node)) {
			const callee = unwrapExpr(node.expression);
			const method = methodNameOf(callee);
			if (method && MUTATING_METHODS.has(method)) {
				const { root } = rootAccess(callee.expression);
				if (root && ts.isIdentifier(root) && constLocals.has(root.text)) {
					found = true;
					return;
				}
			}
		}
		ts.forEachChild(node, findMutation);
	}
	ts.forEachChild(block, findMutation);
	return found;
}

export function collectMutatedParams(fn) {
	const paramIndexByName = new Map();
	(fn.parameters ?? []).forEach((param, idx) => {
		if (ts.isIdentifier(param.name)) paramIndexByName.set(param.name.text, idx);
	});
	const mutatedIndices = new Set();
	if (paramIndexByName.size === 0 || !fn.body) return mutatedIndices;
	function scan(node) {
		if (ts.isBinaryExpression(node) && isAssignmentOp(node.operatorToken.kind)) {
			const { root, hasMember } = rootAccess(node.left);
			if (hasMember && root && ts.isIdentifier(root) && paramIndexByName.has(root.text)) {
				mutatedIndices.add(paramIndexByName.get(root.text));
			}
		} else if (ts.isCallExpression(node)) {
			const callee = unwrapExpr(node.expression);
			const method = methodNameOf(callee);
			if (method && MUTATING_METHODS.has(method)) {
				const { root } = rootAccess(callee.expression);
				if (root && ts.isIdentifier(root) && paramIndexByName.has(root.text)) {
					mutatedIndices.add(paramIndexByName.get(root.text));
				}
			}
		}
		ts.forEachChild(node, scan);
	}
	scan(fn.body);
	return mutatedIndices;
}

export function objectMutatesThis(objLit) {
	let found = false;
	for (const prop of objLit.properties) {
		if (
			!ts.isMethodDeclaration(prop) &&
			!ts.isGetAccessorDeclaration(prop) &&
			!ts.isSetAccessorDeclaration(prop) &&
			!(ts.isPropertyAssignment(prop) && ts.isFunctionExpression(unwrapExpr(prop.initializer)))
		) {
			continue;
		}
		const body = ts.isPropertyAssignment(prop) ? unwrapExpr(prop.initializer).body : prop.body;
		if (!body) continue;
		function scan(node) {
			if (found) return;
			if (
				ts.isFunctionDeclaration(node) ||
				ts.isFunctionExpression(node) ||
				ts.isClassDeclaration(node) ||
				ts.isClassExpression(node)
			) {
				return;
			}
			if (ts.isBinaryExpression(node) && isAssignmentOp(node.operatorToken.kind)) {
				const { root, hasMember } = rootAccess(node.left);
				if (hasMember && root?.kind === ts.SyntaxKind.ThisKeyword) found = true;
			} else if (ts.isCallExpression(node)) {
				const callee = unwrapExpr(node.expression);
				const method = methodNameOf(callee);
				if (method && MUTATING_METHODS.has(method)) {
					const { root } = rootAccess(callee.expression);
					if (root?.kind === ts.SyntaxKind.ThisKeyword) found = true;
				}
			}
			ts.forEachChild(node, scan);
		}
		scan(body);
		if (found) return true;
	}
	return false;
}
