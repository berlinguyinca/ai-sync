import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importMcp } from "../../../src/core/policy/mcp.js";
import { type SecretCtx, scrubArgs, scrubCommand } from "../../../src/core/policy/mcp-scrub.js";

const ctx = (): SecretCtx => ({ id: "srv", source: "s", secrets: [], placeholders: [] });
const args = (a: string[]): string => JSON.stringify(scrubArgs(a, ctx()).args);
const cmd = (c: string): string => scrubCommand(c, ctx());
const S = "hunter2x";
const ref = (n: string): string => ["$", "{", n, "}"].join("");

describe("issue #446: leak forms", () => {
	const cases: Array<[string, () => string]> = [
		["quoted flag, quoted value", () => cmd(`tool '--token' '${S}'`)],
		["quoted flag, bare value", () => cmd(`tool "--token" ${S}`)],
		["flag with attached quoted value", () => cmd(`tool --token"${S}"`)],
		["flag with attached quoted value (arg)", () => args([`--token"${S}"`])],
		["ANSI-C value in text", () => cmd(`tool --api-key=$'${S}'`)],
		["ANSI-C value in arg", () => args([`--api-key=$'${S}'`])],
		["Windows switch in text", () => cmd(`tool /password:${S}`)],
		["Windows switch as arg", () => args([`/password:${S}`])],
		["ref plus literal arg", () => args([`\${A}${S}${S}${S}1`])],
		["flag then $VAR_suffix", () => args(["--token", `$HOME_${S}`])],
		["flag then $VAR_suffix in text", () => cmd(`tool --token $HOME_${S}`)],
		["unquoted nested JSON", () => cmd(`run --cfg {"auth":{"p":"${S}"}}`)],
		["unquoted nested JSON array", () => cmd(`run --cfg {"tokens":["${S}"]}`)],
	];
	for (const [name, f] of cases) {
		it(`scrubs ${name}`, () => {
			expect(f()).not.toContain(S);
		});
	}

	it("keeps benign look-alikes", () => {
		expect(cmd("tool --port 80 --name x")).toBe("tool --port 80 --name x");
		expect(args([`${ref("HOME")}/projects/app`])).toContain(`${ref("HOME")}/projects/app`);
		expect(args(["--token", ref("MY_TOKEN")])).toContain(ref("MY_TOKEN"));
		expect(cmd("cd /usr/local/bin")).toBe("cd /usr/local/bin");
		expect(cmd(`run --cfg {"port":{"n":1}}`)).toContain(`"port":{"n":1}`);
	});
});

describe("issue #446: reporting and ordering", () => {
	const saved = { ...process.env };
	afterEach(() => {
		for (const k of ["CODEX_HOME", "XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR"]) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	});
	const mk = async (files: Record<string, unknown>): Promise<string> => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-446-"));
		for (const [f, v] of Object.entries(files)) {
			await fs.mkdir(path.dirname(path.join(home, f)), { recursive: true });
			await fs.writeFile(path.join(home, f), JSON.stringify(v));
		}
		process.env.CODEX_HOME = path.join(home, ".codex");
		process.env.XDG_CONFIG_HOME = path.join(home, ".config");
		process.env.PI_CODING_AGENT_DIR = path.join(home, ".pi", "agent");
		return home;
	};

	it("reports an env key that fails EnvName by its safe form, not the raw key", async () => {
		const home = await mk({
			".claude.json": { mcpServers: { s: { command: "srv", env: { "my-key": "fake-value" } } } },
		});
		const r = await importMcp(home);
		expect(r.inlineSecrets.map((x) => x.key)).toEqual(["env:ENTRY0"]);
	});

	it("reports a same-name conflict even when the first definition merged elsewhere", async () => {
		const home = await mk({
			".claude.json": { mcpServers: { foo: { command: "srv" } } },
			".config/opencode/opencode.json": { mcp: { bar: { type: "local", command: ["srv"] } } },
			".pi/agent/mcp.json": { mcpServers: { bar: { command: "other" } } },
		});
		const r = await importMcp(home);
		expect(r.servers.map((s) => s.id)).toEqual(["foo"]);
		expect(r.conflicts.some((c) => c.startsWith("bar:"))).toBe(true);
	});
});

describe("issue #446 review round 1", () => {
	const P = (n: string): string => ref(`MCP_SRV_${n}`);

	it("does not re-scrub the placeholder left by nested JSON redaction", () => {
		const c = ctx();
		expect(scrubCommand(`run --cfg {"auth":{"p":"${S}"}}`, c)).toBe(
			`run --cfg {"auth":${P("AUTH")}}`,
		);
		expect(c.secrets).toHaveLength(1);
		expect(c.placeholders).toEqual(["MCP_SRV_AUTH"]);
	});

	for (const k of [9, 10, 100, 5000]) {
		it(`fails closed for ${k} backslashes before a quote`, () => {
			const bs = "\\".repeat(k);
			expect(cmd(`{"password":${bs}"${S}"}`)).not.toContain(S);
			expect(cmd(`${bs}"password${bs}":${bs}"${S}${bs}"`)).not.toContain(S);
			expect(cmd(`{"auth":${bs}{"p":"${S}"}}`)).not.toContain(S);
		});
	}

	const exact: Array<[string, string, string]> = [
		[`tool '--token'=${S}`, `tool '--token'=${P("TOKEN")}`, "quoted flag, eq, bare"],
		[`tool "--token"=${S}`, `tool "--token"=${P("TOKEN")}`, "dq flag, eq, bare"],
		[`tool "--api-key"='${S}'`, `tool "--api-key"='${P("API_KEY")}'`, "dq flag, eq, sq value"],
		[`tool "--token"="${S}"`, `tool "--token"="${P("TOKEN")}"`, "dq flag, eq, dq value"],
		[`tool --token $'${S}'`, `tool --token "${P("TOKEN")}"`, "ANSI-C after flag"],
		[`tool --api-key=$'${S}'`, `tool --api-key="${P("API_KEY")}"`, "ANSI-C after eq"],
	];
	for (const [input, out, name] of exact) {
		it(`scrubs ${name} exactly`, () => {
			const c = ctx();
			expect(scrubCommand(input, c)).toBe(out);
			expect(c.secrets).toHaveLength(1);
			expect(c.placeholders).toHaveLength(1);
		});
	}
});

describe("issue #446 review round 2", () => {
	it("keeps Unix path pairs and still scrubs Windows switches", () => {
		const c = ctx();
		const out = scrubArgs(["run", "-v", "/secrets:/run/secrets", "img"], c).args;
		expect(out).toEqual(["run", "-v", "/secrets:/run/secrets", "img"]);
		expect(cmd("docker -v /keys:/keys img")).toBe("docker -v /keys:/keys img");
		expect(c.secrets).toHaveLength(0);
		expect(cmd(`tool /password:${S}`)).not.toContain(S);
		expect(args([`/password:${S}`])).not.toContain(S);
	});
});

describe("issue #446 round 4: equals-form reference names", () => {
	it("scrubs --token=$HOME_secret in args and commands", () => {
		expect(args(["--token=$HOME_hunter2x"])).not.toContain("hunter2x");
		expect(cmd("tool --token=$HOME_hunter2x")).not.toContain("hunter2x");
		expect(cmd("tool --token=${HOME_hunter2x}")).not.toContain("hunter2x");
		expect(cmd("tool token=$HOME_hunter2x")).not.toContain("hunter2x");
	});
	it("keeps upper-case env references in equals form", () => {
		expect(args(["--token=$API_TOKEN"])).toContain("$API_TOKEN");
		expect(cmd(`tool --token=${ref("API_TOKEN")}`)).toContain(ref("API_TOKEN"));
		expect(cmd("tool token=$API_TOKEN")).toContain("$API_TOKEN");
	});
});

describe("issue #446 round 5: non-env reference names under sensitive keys", () => {
	const leaks: Array<[string, string]> = [
		["json arg", args(['{"password":"$HOME_hunter2x"}'])],
		["flag json arg", args(["--cfg", '{"password":"$HOME_hunter2x"}'])],
		["inline json", cmd('run {"password":$HOME_hunter2x}')],
		["-H arg", args(["-H", "Authorization: Bearer $HOME_hunter2x"])],
		["inline header", cmd('curl -H "X-Api-Key: $HOME_hunter2x"')],
	];
	for (const [name, out] of leaks) {
		it(`scrubs ${name}`, () => expect(out).not.toContain("hunter2x"));
	}
	it("keeps upper-case references", () => {
		expect(args(['{"password":"$API_TOKEN"}'])).toContain("$API_TOKEN");
		expect(cmd('run {"password":$API_TOKEN}')).toContain("$API_TOKEN");
		expect(args(["-H", "Authorization: Bearer $API_TOKEN"])).toContain("$API_TOKEN");
		expect(cmd('curl -H "X-Api-Key: $API_TOKEN"')).toContain("$API_TOKEN");
		expect(cmd(`curl -H "X-Api-Key: ${ref("API_TOKEN")}"`)).toContain(ref("API_TOKEN"));
	});
});

describe("issue #455: free-text Bearer keeps only upper-case env refs", () => {
	it("scrubs a lower-case reference", () => {
		expect(cmd("curl -H 'Bearer ${my_token}'")).not.toContain("my_token");
	});
	it("scrubs a mixed-prefix reference", () => {
		expect(cmd("x Bearer $HOME_x")).not.toContain("HOME_x");
	});
	it("keeps an upper-case reference", () => {
		expect(cmd("x Bearer ${API_TOKEN}")).toContain("${API_TOKEN}");
	});
});

describe("issue #520: glued safe reference and '=' header lead", () => {
	const glued = (tail: string): string => `curl -H 'Authorization: Bearer '${tail} https://x`;

	it("keeps a lone safe reference in the glued curl idiom", () => {
		for (const tail of [`"$TOKEN"`, `"${ref("TOKEN")}"`, "$TOKEN", ref("TOKEN")]) {
			expect(cmd(glued(tail))).toBe(glued(tail));
		}
		expect(cmd(`curl -H 'Authorization: '"$TOKEN"`)).toBe(`curl -H 'Authorization: '"$TOKEN"`);
	});

	it("still redacts every other glued tail", () => {
		const tails = [
			`"$(cat f)"`,
			`"$TOKEN"x`,
			`"$TOKEN$OTHER"`,
			`"${S}"`,
			`${S}`,
			`'${S}'`,
			`"$HOME_${S}"`,
			`"$token"`,
			`"\`cat f\`"`,
			`"\${TOKEN:-${S}}"`,
			`"$TOKEN""${S}"`,
		];
		for (const tail of tails) {
			const out = cmd(glued(tail));
			expect(out, tail).not.toContain(S);
			expect(out, tail).not.toContain("cat f");
			expect(out, tail).not.toContain("$OTHER");
			expect(out, tail).not.toContain("$TOKEN");
		}
	});

	it("redacts a literal before the closing quote even with a safe tail", () => {
		const out = cmd(`curl -H 'Authorization: Bearer ${S}'"$TOKEN"`);
		expect(out).not.toContain(S);
	});

	it("leaves non-header '=' values alone in command text", () => {
		for (const c of [
			"tool --scope=auth:read",
			"tool --sort=key:asc",
			"tool -v=secrets:/data",
			"tool x=Authorization:abc",
		]) {
			expect(cmd(c)).toBe(c);
		}
	});

	it("still redacts '=' header leads after header flags", () => {
		for (const c of [
			`tool --header=Authorization: Bearer ${S}`,
			`tool -H=Authorization:${S}`,
			`tool --headers=X-Api-Key:${S}`,
			`tool --custom-header=X-Token:${S}`,
			`tool --header="Authorization: Bearer ${S}"`,
			`tool 'Authorization:${S}'`,
			`curl "--header"=Authorization:${S}`,
			`curl '--header'=Authorization:${S}`,
			`tool headers=Authorization:${S}`,
			`tool HTTP_HEADERS=Authorization:${S}`,
			`tool -Hx=Authorization:${S}`,
			`tool --data=Authorization:${S}`,
			`tool -d=Authorization:${S}`,
			`tool -b=Cookie:${S}`,
		]) {
			expect(cmd(c), c).not.toContain(S);
		}
	});

	it("keeps redacting sensitive-named assignments (fail closed)", () => {
		expect(cmd(`KEY=${S}`)).not.toContain(S);
		expect(cmd(`tool --api-key=${S}`)).not.toContain(S);
	});
});

describe("issue #521: residual glued-tail leaks", () => {
	const T = "TAILtext9";

	it("treats a closer glued to more word text as part of the glued tail", () => {
		for (const closer of ["]", ")", "}", ",", "),", ")]", "),}"]) {
			const out = cmd(`curl -H "X-Api-Key: ${S}"${closer}${T} https://x`);
			expect(out, closer).not.toContain(S);
			expect(out, closer).not.toContain(T);
			expect(out, closer).toContain("https://x");
		}
		const sq = cmd(`curl -H 'X-Api-Key: ${S}']${T} https://x`);
		expect(sq).not.toContain(S);
		expect(sq).not.toContain(T);
	});

	it("keeps later arguments after a real closing mark", () => {
		for (const tail of ["", "]", ")", "}", ",", "));", ";", "&&", "|"]) {
			const out = cmd(`curl -H "X-Api-Key: ${S}"${tail} next-arg https://x`);
			expect(out, tail).not.toContain(S);
			expect(out, tail).toContain("next-arg https://x");
		}
		const sep = cmd(`curl -H "X-Api-Key: ${S}");echo kept`);
		expect(sep).not.toContain(S);
		expect(sep).toContain("echo kept");
	});

	it("takes the whole word for a bare Bearer value with an escaped quote", () => {
		for (const q of [`\\"`, `\\'`, `\\"\\"`, `\\'\\"`]) {
			const out = cmd(`echo Bearer abc${q}${S} next`);
			expect(out, q).not.toContain(S);
			expect(out, q).toContain(" next");
		}
	});

	it("still closes a bare Bearer value at an escaped closing quote", () => {
		const out = cmd(`x {\\"msg\\":\\"Bearer ${S}\\",\\"keep\\":1}`);
		expect(out).not.toContain(S);
		expect(out).toContain(`\\"keep\\":1`);
	});

	it("redacts a JSON string value to its real closing quote", () => {
		for (const wrap of ["'", ""]) {
			const out = cmd(`tool ${wrap}{"Authorization":"Bearer x\\"${S}","other":"keep"}${wrap}`);
			expect(out, wrap).not.toContain(S);
		}
		const out = cmd(`tool '{"Authorization":"Bearer x\\"${S}"}'`);
		expect(out).not.toContain(S);
		expect(out).toContain(`"}'`);
		const two = cmd(`tool '{"token":"a\\"${S}","other":"keep"}'`);
		expect(two).not.toContain(S);
		expect(two).toContain(`"other":"keep"`);
		const bs = cmd(`tool '{"token":"a\\\\b${S}"}'`);
		expect(bs).not.toContain(S);
	});

	it("redacts an unterminated JSON string value", () => {
		expect(cmd(`tool '{"token":"${S}`)).not.toContain(S);
	});

	it("skips ANSI-C words with escaped quotes inside a glued tail", () => {
		const out = cmd(`curl -H 'X-Api-Key: a'$'t\\' ${S}' https://x`);
		expect(out).not.toContain(S);
		expect(out).toContain("https://x");
		const dq = cmd(`curl -H "X-Api-Key: a"$'t\\' ${S}\\\\' https://x`);
		expect(dq).not.toContain(S);
		expect(dq).toContain("https://x");
		const open = cmd(`curl -H 'X-Api-Key: a'$'t\\' ${S}`);
		expect(open).not.toContain(S);
	});

	it("never leaks after the kept glued safe-reference idiom", () => {
		const idiom = `curl -H 'Authorization: Bearer '"$TOKEN"`;
		expect(cmd(`${idiom} "X-Api-Key: ${S}"`)).not.toContain(S);
		expect(cmd(`${idiom} -H "X-Api-Key: ${S}"`)).not.toContain(S);
		expect(cmd(`${idiom} 'Authorization: ${S}'`)).not.toContain(S);
		expect(cmd(`${idiom} "--token" "${S}"`)).not.toContain(S);
		expect(cmd(`${idiom} --token "${S}"`)).not.toContain(S);
		expect(cmd(`${idiom} -H "Cookie: a=${S}"`)).not.toContain(S);
		expect(cmd(`${idiom} https://x`)).toBe(`${idiom} https://x`);
	});

	it("finds a sensitive header after another header inside one header word", () => {
		const cases = [
			`curl --header=Accept:x,Authorization:${S}`,
			`curl --header=Accept:x,Authorization:Bearer ${S}`,
			`curl --headers=Accept:x,X-Api-Key:${S}`,
			`curl --header=Accept:x;Authorization:${S}`,
			`curl --header=Accept:x,Accept-Language:y,Cookie:${S}`,
			`curl --header="Accept:x,Authorization:${S}"`,
			`curl -H "Accept:x,Authorization:${S}"`,
			`curl -H 'Accept:x,Authorization:${S}'`,
			`curl -H "Accept: x,Authorization: ${S}"`,
			`curl 'Accept:x,Authorization:${S}'`,
			`Accept:x,Authorization:${S}`,
			`curl HTTP_HEADERS=Accept:x,Authorization:${S}`,
			`curl -H=Accept:x,Authorization:${S}`,
		];
		for (const c of cases) {
			expect(cmd(c), c).not.toContain(S);
		}
	});

	it("keeps comma-joined values that are not header words", () => {
		for (const c of [
			"tool --scope=auth:read,write",
			"tool --sort=key:asc,name:desc",
			"tool --set=a:b,c:d --other=x",
		]) {
			expect(cmd(c)).toBe(c);
		}
	});
});

describe("issue #521: reviewer findings", () => {
	it("redacts a bare quoted word right after the kept glued idiom", () => {
		const idiom = `curl -H 'Authorization: Bearer '"$TOKEN"`;
		for (const w of [`"${S}"`, `'${S}'`]) {
			const out = cmd(`${idiom} ${w} https://x`);
			expect(out, w).not.toContain(S);
			expect(out, w).toContain("https://x");
			expect(out, w).toContain(idiom);
		}
		expect(cmd(`${idiom} "https://x/y"`)).toBe(`${idiom} "https://x/y"`);
	});

	it("redacts header words after an escaped-quote flag spelling", () => {
		for (const c of [
			`\\"--header\\"=Cookie: ${S}`,
			`\\"-H\\"=Authorization: ${S}`,
			`\\\\\\"-H\\\\\\"=Authorization:${S}`,
			`\\"--header\\"=Accept:x,X-Auth-Token:${S}`,
		]) {
			expect(cmd(c), c).not.toContain(S);
		}
	});

	it("redacts the value after a sensitive flag followed by a header name", () => {
		for (const c of [`--cookie Cookie: ${S}`, `--cookie Authorization: ${S}`]) {
			expect(cmd(c), c).not.toContain(S);
		}
	});
});
