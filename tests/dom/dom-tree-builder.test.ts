import { describe, expect, it } from "vitest";
import { buildSimplifiedDomTree, DomTree } from "../../src/dom/dom-tree-builder.js";

describe("buildSimplifiedDomTree & DomTree", () => {
  it("prunes noise and extracts a simplified tree", () => {
    const html = `
      <html>
        <head>
          <script>alert(1)</script>
          <style>body { color: red; }</style>
        </head>
        <body>
          <header>
            <nav>
              <a href="/home">Home</a>
              <a href="/about">About</a>
            </nav>
          </header>
          <main>
            <h1>Products</h1>
            <article class="product-item">
              <h2>Awesome Headphones</h2>
              <p>Great sound quality and long battery life.</p>
              <button class="buy-btn" onclick="buy(123)">
                <span>Buy Now</span>
              </button>
            </article>
          </main>
        </body>
      </html>
    `;

    const tree = buildSimplifiedDomTree(html);

    // Verify root is body or contains body structure
    expect(tree.root.tag).toBe("body");

    // Traversal assertions
    const dfsTags: string[] = [];
    tree.dfs(node => {
      dfsTags.push(node.tag);
    });

    expect(dfsTags).toContain("main");
    expect(dfsTags).toContain("article");
    expect(dfsTags).toContain("h1");
    expect(dfsTags).toContain("h2");
    expect(dfsTags).toContain("a");
    expect(dfsTags).toContain("button");

    // Noise elements should not be present
    expect(dfsTags).not.toContain("script");
    expect(dfsTags).not.toContain("style");

    // Collapsed child check: child span inside button should NOT be a separate node,
    // and button should have the text content "Buy Now"
    const buyButtonNode = Array.from((tree as any).idMap.values()).find((n: any) => n.tag === "button") as any;
    expect(buyButtonNode).toBeDefined();
    expect(buyButtonNode.text).toBe("Buy Now");
    expect(buyButtonNode.children).toBeUndefined(); // Children are collapsed

    // Direct lookup check
    const id = buyButtonNode.id;
    expect(id).toBeDefined();
    const lookedUp = tree.findById(id!);
    expect(lookedUp).toBe(buyButtonNode);
  });

  it("performs DFS and BFS in the correct order", () => {
    const html = `
      <main>
        <section id="s1">
          <button id="b1">Btn1</button>
        </section>
        <section id="s2">
          <button id="b2">Btn2</button>
        </section>
      </main>
    `;

    const tree = buildSimplifiedDomTree(html);

    const dfsOrder: string[] = [];
    tree.dfs(node => {
      if (node.tag === "button" || node.tag === "section") {
        dfsOrder.push(node.tag + (node.text ? `:${node.text}` : ""));
      }
    });

    // DFS: main -> section (s1) -> button (Btn1) -> section (s2) -> button (Btn2)
    // The tags under main:
    expect(dfsOrder[0]).toBe("section");
    expect(dfsOrder[1]).toBe("button:Btn1");
    expect(dfsOrder[2]).toBe("section");
    expect(dfsOrder[3]).toBe("button:Btn2");

    const bfsOrder: string[] = [];
    tree.bfs(node => {
      if (node.tag === "button" || node.tag === "section") {
        bfsOrder.push(node.tag + (node.text ? `:${node.text}` : ""));
      }
    });

    // BFS: section (s1), section (s2) -> button (Btn1), button (Btn2)
    expect(bfsOrder[0]).toBe("section");
    expect(bfsOrder[1]).toBe("section");
    expect(bfsOrder[2]).toBe("button:Btn1");
    expect(bfsOrder[3]).toBe("button:Btn2");
  });

  it("serializes tree to a clean XML-like structure", () => {
    const html = `
      <main class="main-content">
        <h1 id="title-main">Main Title</h1>
        <button onclick="clickMe()" class="submit-btn">Submit</button>
      </main>
    `;

    const tree = buildSimplifiedDomTree(html);
    const xml = tree.toXMLString();

    expect(xml).toContain('<main class="main-content">');
    expect(xml).toContain('<h1 id="title-main" text="Main Title" />');
    expect(xml).toContain('agent-id="1"');
    expect(xml).toContain('class="submit-btn"');
    expect(xml).toContain('onclick="clickMe()"');
    expect(xml).toContain('text="Submit"');
    expect(xml).toContain("</main>");
  });
});
