# DECA COTW 地图增强油猴脚本

这是一个为 [DECA theHunter: COTW 地图](https://mathartbang.com/deca/hp/map.html) 提供的养猎辅助工具。

它结合存档中的个体分数，让你自己写一小段 JS 筛选函数，
逐群挑出要选中的个体，并在地图上标出包含目标个体的兽群。

![筛选面板与地图筛选效果](example.jpeg)

## 使用场景

养猎时，我们通常需要持续击杀某些特定类型种群中的特定分数、体重、性别的个体。
例如，养驼鹿前期通常需要保留 2 级和 5 级的雄性、击杀 3–4 级雄性，减数时，需要不断制造寡妇驼鹿来压制雄性数量。
而已有地图只有每个兽群的最高分，看不到群内每只个体的分数、体重和性别，难以定位具体该杀哪几只、该留哪几只。

这个脚本在原地图的基础上，增加了代码框筛选和群内个体分数查看。
你在代码框里定义 `function filter(individuals, context)`，函数会拿到一个兽群的全部个体，返回要选中的个体子集。
被选中的个体会勾上对应兽群，并进入左侧已选列表。
点击地图区域后，也能查看该位置兽群的个体分数，方便你在地图上逐点查看和安排狩猎。

选好存档文件后，游戏每轮狩猎都会把新分数写回这个文件，你点一次“刷新存档”重新解析就行，不用反复重新选择导入。

## 核心功能

| 功能           | 说明                                                                |
| -------------- | ------------------------------------------------------------------- |
| 单文件存档刷新 | 选择一个 `animal_population_*` 文件，点击“刷新存档”时重新解析。     |
| 个体筛选       | 在代码框里写 `filter(individuals, context)`，逐群返回要选中的个体。 |
| 可用物种       | 列出当前地图的全部物种（群数与个体数），名称可选中复制。            |
| 筛选代码预设   | 保存命名的筛选代码，在下拉框里快速套用。                            |
| 个体信息查看   | 在种群树中查看兽群内个体分数、性别和体重。                          |
| 已选个体列表   | 筛选命中的个体追加到面板左侧列表，可逐只取消、排序、全选。          |
| 地图区域分数   | 点击地图区域，查看该位置的兽群及其个体分数。                        |

## 安装

1. 在浏览器里装好 Tampermonkey（油猴）。
2. 在 Tampermonkey 中新建脚本，将 `cotw-population-filter.user.js` 的全部内容粘贴进去并保存。
3. 打开或刷新 [DECA theHunter: COTW 地图](https://mathartbang.com/deca/hp/map.html)。
4. 按地图原有方式导入存档。完成后，页面右上角会出现“种群筛选”面板。

## 使用方法

1. 点“选择存档文件”选好存档，之后点“刷新存档”更新。
2. 展开“可用物种”看物种名（可选中复制），在代码框里写筛选条件，字段都写在模板注释里。
3. 点“筛选并加入列表”，命中的个体会进左侧列表并勾上对应兽群。
4. 点地图区域或展开种群树可看每群的个体分数。
5. 点“保存”，在弹窗里给当前代码命名存成预设，之后从下拉框套用。
6. 面板可拖动，点标题折叠。

## 示例筛选条件

把下面任意一种换进代码框即可，物种名照抄“可用物种”里的原名。

筛选某个分数段和体重段的驼鹿：

```js
function filter(individuals, context) {
  if (context.species !== "Moose") return [];
  return individuals.filter(
    (a) => a.score >= 180 && a.score < 230 && a.weight >= 470 && a.weight < 600,
  );
}
```

筛选非独行、体重大于 470 的公驼鹿：

```js
function filter(individuals, context) {
  if (context.species !== "Moose" || individuals.length < 2) return [];
  return individuals.filter((a) => a.gender === "male" && a.weight > 470);
}
```

筛选非母独群中、体重小于 470 的雄性驼鹿：

```js
function filter(individuals, context) {
  if (context.species !== "Moose") return [];
  const females = individuals.filter((a) => a.gender === "female").length;
  if (females === 1) return [];
  return individuals.filter((a) => a.gender === "male" && a.weight < 470);
}
```

## 使用提醒

本脚本用于辅助查看和筛选地图上的兽群，不会修改存档，也不会自动执行狩猎操作。
筛选代码由你自己编写并在当前页面运行。函数抛错或返回的不是数组时，整次筛选会中止，已选列表保持原样。
筛选结果可帮助你缩小目标范围，最终仍请结合游戏内实际情况判断。
