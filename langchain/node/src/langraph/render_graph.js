async function getMermaidGraphDefinition(app) {
  const drawableGraph = await app.getGraphAsync();
  return drawableGraph.drawMermaid();
}

async function drawGraph({
  app,
  title,
}) {
  const mermaidGraph = await getMermaidGraphDefinition(app);

  console.log("#######################################");
  console.log("###  ВЫВОД ГРАФА В ФОРМАТЕ MERMAID  ###");
  console.log("#######################################");
  console.log(`${title}:`);
  console.log(mermaidGraph);
  console.log("Вставь код выше на сайт https://mermaid.live/");

  return {
    mermaidGraph,
  };
}

export { drawGraph, getMermaidGraphDefinition };
