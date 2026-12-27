[out:json][timeout:60][bbox:28.6200,77.2050,28.6430,77.2320];
(
  way[highway~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential)(_link)?$"];
  way[building];
  relation[building][type=multipolygon];
  way[leisure~"^(park|garden)$"];
);
out body;
>;
out skel qt;
node[highway=traffic_signals];
out body;
