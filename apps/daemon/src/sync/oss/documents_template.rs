//! The starter documents library a brand-new team gets once.
//!
//! A new team used to start with a completely empty `documents/` root, so every
//! team had to invent the folder layout and the document conventions from
//! scratch before anything could be written down (issue #2796). This module
//! carries the fixed template — a full knowledge-base skeleton of nine
//! numbered top-level folders (`00_入口与规则` … `08_收件箱`) with their
//! READMEs, rules, SOP/template placeholders, skill library, company policies
//! (员工手册 / 人事 / 财务 / 行政 / 合规) and an inbox — that the sync engine
//! lays down for a team that has never had any documents.
//!
//! Deliberately narrow:
//!
//! - **Documents only.** `knowledge/` still grows as a Wiki compiled from
//!   `documents/` by "维护 Wiki"; nothing is written under `knowledge/`.
//! - **One-shot, never re-applied.** The engine seeds only when the full
//!   manifest holds no `documents/` row at all (a team with history — even a
//!   team that deleted everything — is left alone; see
//!   `should_seed_documents_template` in `engine`).
//! - **Never overwrites.** A file that already exists on disk is skipped, so a
//!   user edit is safe even if the seed runs again before the first push.
//! - **Ordinary sync content afterwards.** Once written, the files are scanned
//!   and pushed like anything the user typed; the team owns them from that
//!   moment and may rename, edit or delete them freely.

use std::path::Path;

/// One template file: path relative to the sync content root (always under
/// `documents/`) plus its body.
pub struct TemplateFile {
    pub rel_path: &'static str,
    pub body: &'static str,
}

macro_rules! template_file {
    ($rel:literal, $asset:literal) => {
        TemplateFile {
            rel_path: concat!("documents/", $rel),
            body: include_str!(concat!("../../../assets/documents-templates/", $asset)),
        }
    };
}

/// The template, in the order it is written to disk. Directory names are
/// Chinese and numbered on purpose — the number prefix keeps the top-level
/// folders in reading order, and the sync path validator allows them (segment
/// limit 255 bytes).
pub const TEMPLATE_FILES: &[TemplateFile] = &[
    template_file!("00_入口与规则/AGENTS.md", "00_入口与规则/AGENTS.md"),
    template_file!("00_入口与规则/公司/README.md", "00_入口与规则/公司/README.md"),
    template_file!("00_入口与规则/公司/公司介绍.md", "00_入口与规则/公司/公司介绍.md"),
    template_file!("00_入口与规则/公司/战略与年度目标.md", "00_入口与规则/公司/战略与年度目标.md"),
    template_file!("00_入口与规则/公司/管理层角色.md", "00_入口与规则/公司/管理层角色.md"),
    template_file!("00_入口与规则/公司/组织架构.md", "00_入口与规则/公司/组织架构.md"),
    template_file!("00_入口与规则/公司/重大决策记录.md", "00_入口与规则/公司/重大决策记录.md"),
    template_file!("00_入口与规则/变更日志.md", "00_入口与规则/变更日志.md"),
    template_file!("00_入口与规则/新人上岗/README.md", "00_入口与规则/新人上岗/README.md"),
    template_file!("00_入口与规则/术语表.md", "00_入口与规则/术语表.md"),
    template_file!("01_公司资产与品牌/README.md", "01_公司资产与品牌/README.md"),
    template_file!("01_公司资产与品牌/企业文化/README.md", "01_公司资产与品牌/企业文化/README.md"),
    template_file!("01_公司资产与品牌/企业文化/使命、愿景、价值观.md", "01_公司资产与品牌/企业文化/使命、愿景、价值观.md"),
    template_file!("01_公司资产与品牌/企业文化/公司口号.md", "01_公司资产与品牌/企业文化/公司口号.md"),
    template_file!("01_公司资产与品牌/企业文化/公司理念.md", "01_公司资产与品牌/企业文化/公司理念.md"),
    template_file!("01_公司资产与品牌/品牌/README.md", "01_公司资产与品牌/品牌/README.md"),
    template_file!("01_公司资产与品牌/品牌/品牌口径.md", "01_公司资产与品牌/品牌/品牌口径.md"),
    template_file!("01_公司资产与品牌/品牌/视觉识别VI.md", "01_公司资产与品牌/品牌/视觉识别VI.md"),
    template_file!("01_公司资产与品牌/对外物料/README.md", "01_公司资产与品牌/对外物料/README.md"),
    template_file!("01_公司资产与品牌/对外物料/公司介绍PPT.md", "01_公司资产与品牌/对外物料/公司介绍PPT.md"),
    template_file!("01_公司资产与品牌/对外物料/官网文案.md", "01_公司资产与品牌/对外物料/官网文案.md"),
    template_file!("01_公司资产与品牌/对外物料/标准案例库.md", "01_公司资产与品牌/对外物料/标准案例库.md"),
    template_file!("01_公司资产与品牌/对外物料/资质证书清单.md", "01_公司资产与品牌/对外物料/资质证书清单.md"),
    template_file!("01_公司资产与品牌/素材索引/README.md", "01_公司资产与品牌/素材索引/README.md"),
    template_file!("01_公司资产与品牌/素材索引/素材索引表.md", "01_公司资产与品牌/素材索引/素材索引表.md"),
    template_file!("02_产品与服务/README.md", "02_产品与服务/README.md"),
    template_file!("02_产品与服务/TeamClu 企业AI应用平台/00_产品概览.md", "02_产品与服务/TeamClu 企业AI应用平台/00_产品概览.md"),
    template_file!("02_产品与服务/TeamClu 企业AI应用平台/01_卖点与FAQ.md", "02_产品与服务/TeamClu 企业AI应用平台/01_卖点与FAQ.md"),
    template_file!("02_产品与服务/TeamClu 企业AI应用平台/02_资料与链接.md", "02_产品与服务/TeamClu 企业AI应用平台/02_资料与链接.md"),
    template_file!("02_产品与服务/群策AI企业内训课程/00_产品概览.md", "02_产品与服务/群策AI企业内训课程/00_产品概览.md"),
    template_file!("02_产品与服务/群策AI企业内训课程/01_卖点与FAQ.md", "02_产品与服务/群策AI企业内训课程/01_卖点与FAQ.md"),
    template_file!("02_产品与服务/群策AI企业内训课程/02_资料与链接.md", "02_产品与服务/群策AI企业内训课程/02_资料与链接.md"),
    template_file!("02_产品与服务/群策AI企业家俱乐部/00_产品概览.md", "02_产品与服务/群策AI企业家俱乐部/00_产品概览.md"),
    template_file!("02_产品与服务/群策AI企业家俱乐部/01_卖点与FAQ.md", "02_产品与服务/群策AI企业家俱乐部/01_卖点与FAQ.md"),
    template_file!("02_产品与服务/群策AI企业家俱乐部/02_资料与链接.md", "02_产品与服务/群策AI企业家俱乐部/02_资料与链接.md"),
    template_file!("02_产品与服务/群策AI商学院/00_产品概览.md", "02_产品与服务/群策AI商学院/00_产品概览.md"),
    template_file!("02_产品与服务/群策AI商学院/01_卖点与FAQ.md", "02_产品与服务/群策AI商学院/01_卖点与FAQ.md"),
    template_file!("02_产品与服务/群策AI商学院/02_资料与链接.md", "02_产品与服务/群策AI商学院/02_资料与链接.md"),
    template_file!("02_产品与服务/群策AI陪跑服务/00_产品概览.md", "02_产品与服务/群策AI陪跑服务/00_产品概览.md"),
    template_file!("02_产品与服务/群策AI陪跑服务/01_卖点与FAQ.md", "02_产品与服务/群策AI陪跑服务/01_卖点与FAQ.md"),
    template_file!("02_产品与服务/群策AI陪跑服务/02_资料与链接.md", "02_产品与服务/群策AI陪跑服务/02_资料与链接.md"),
    template_file!("03_部门知识/README.md", "03_部门知识/README.md"),
    template_file!("03_部门知识/_岗位手册模板.md", "03_部门知识/_岗位手册模板.md"),
    template_file!("03_部门知识/产研中心/00_部门规则.md", "03_部门知识/产研中心/00_部门规则.md"),
    template_file!("03_部门知识/产研中心/01_SOP/README.md", "03_部门知识/产研中心/01_SOP/README.md"),
    template_file!("03_部门知识/产研中心/02_模板/README.md", "03_部门知识/产研中心/02_模板/README.md"),
    template_file!("03_部门知识/产研中心/03_数据与口径/README.md", "03_部门知识/产研中心/03_数据与口径/README.md"),
    template_file!("03_部门知识/产研中心/04_部门资产/README.md", "03_部门知识/产研中心/04_部门资产/README.md"),
    template_file!("03_部门知识/产研中心/05_工作记录/README.md", "03_部门知识/产研中心/05_工作记录/README.md"),
    template_file!("03_部门知识/产研中心/06_岗位手册/README.md", "03_部门知识/产研中心/06_岗位手册/README.md"),
    template_file!("03_部门知识/产研中心/README.md", "03_部门知识/产研中心/README.md"),
    template_file!("03_部门知识/人事中心/00_部门规则.md", "03_部门知识/人事中心/00_部门规则.md"),
    template_file!("03_部门知识/人事中心/01_SOP/README.md", "03_部门知识/人事中心/01_SOP/README.md"),
    template_file!("03_部门知识/人事中心/02_模板/README.md", "03_部门知识/人事中心/02_模板/README.md"),
    template_file!("03_部门知识/人事中心/03_数据与口径/README.md", "03_部门知识/人事中心/03_数据与口径/README.md"),
    template_file!("03_部门知识/人事中心/04_部门资产/README.md", "03_部门知识/人事中心/04_部门资产/README.md"),
    template_file!("03_部门知识/人事中心/05_工作记录/README.md", "03_部门知识/人事中心/05_工作记录/README.md"),
    template_file!("03_部门知识/人事中心/06_岗位手册/README.md", "03_部门知识/人事中心/06_岗位手册/README.md"),
    template_file!("03_部门知识/人事中心/README.md", "03_部门知识/人事中心/README.md"),
    template_file!("03_部门知识/财务中心/00_部门规则.md", "03_部门知识/财务中心/00_部门规则.md"),
    template_file!("03_部门知识/财务中心/01_SOP/README.md", "03_部门知识/财务中心/01_SOP/README.md"),
    template_file!("03_部门知识/财务中心/02_模板/README.md", "03_部门知识/财务中心/02_模板/README.md"),
    template_file!("03_部门知识/财务中心/03_数据与口径/README.md", "03_部门知识/财务中心/03_数据与口径/README.md"),
    template_file!("03_部门知识/财务中心/04_部门资产/README.md", "03_部门知识/财务中心/04_部门资产/README.md"),
    template_file!("03_部门知识/财务中心/05_工作记录/README.md", "03_部门知识/财务中心/05_工作记录/README.md"),
    template_file!("03_部门知识/财务中心/06_岗位手册/README.md", "03_部门知识/财务中心/06_岗位手册/README.md"),
    template_file!("03_部门知识/财务中心/README.md", "03_部门知识/财务中心/README.md"),
    template_file!("03_部门知识/运营中心/00_部门规则.md", "03_部门知识/运营中心/00_部门规则.md"),
    template_file!("03_部门知识/运营中心/01_SOP/README.md", "03_部门知识/运营中心/01_SOP/README.md"),
    template_file!("03_部门知识/运营中心/02_模板/README.md", "03_部门知识/运营中心/02_模板/README.md"),
    template_file!("03_部门知识/运营中心/03_数据与口径/README.md", "03_部门知识/运营中心/03_数据与口径/README.md"),
    template_file!("03_部门知识/运营中心/04_部门资产/README.md", "03_部门知识/运营中心/04_部门资产/README.md"),
    template_file!("03_部门知识/运营中心/05_工作记录/README.md", "03_部门知识/运营中心/05_工作记录/README.md"),
    template_file!("03_部门知识/运营中心/06_岗位手册/README.md", "03_部门知识/运营中心/06_岗位手册/README.md"),
    template_file!("03_部门知识/运营中心/README.md", "03_部门知识/运营中心/README.md"),
    template_file!("03_部门知识/销售中心/00_部门规则.md", "03_部门知识/销售中心/00_部门规则.md"),
    template_file!("03_部门知识/销售中心/01_SOP/README.md", "03_部门知识/销售中心/01_SOP/README.md"),
    template_file!("03_部门知识/销售中心/02_模板/README.md", "03_部门知识/销售中心/02_模板/README.md"),
    template_file!("03_部门知识/销售中心/03_数据与口径/README.md", "03_部门知识/销售中心/03_数据与口径/README.md"),
    template_file!("03_部门知识/销售中心/04_部门资产/README.md", "03_部门知识/销售中心/04_部门资产/README.md"),
    template_file!("03_部门知识/销售中心/05_工作记录/README.md", "03_部门知识/销售中心/05_工作记录/README.md"),
    template_file!("03_部门知识/销售中心/06_岗位手册/README.md", "03_部门知识/销售中心/06_岗位手册/README.md"),
    template_file!("03_部门知识/销售中心/README.md", "03_部门知识/销售中心/README.md"),
    template_file!("04_技能库/00_技能索引.md", "04_技能库/00_技能索引.md"),
    template_file!("04_技能库/01_通用技能/01_周报.md", "04_技能库/01_通用技能/01_周报.md"),
    template_file!("04_技能库/01_通用技能/02_会议纪要.md", "04_技能库/01_通用技能/02_会议纪要.md"),
    template_file!("04_技能库/01_通用技能/03_邮件.md", "04_技能库/01_通用技能/03_邮件.md"),
    template_file!("04_技能库/01_通用技能/04_公文.md", "04_技能库/01_通用技能/04_公文.md"),
    template_file!("04_技能库/01_通用技能/05_汇报PPT.md", "04_技能库/01_通用技能/05_汇报PPT.md"),
    template_file!("04_技能库/01_通用技能/README.md", "04_技能库/01_通用技能/README.md"),
    template_file!("04_技能库/02_部门技能/README.md", "04_技能库/02_部门技能/README.md"),
    template_file!("04_技能库/02_部门技能/产研中心/README.md", "04_技能库/02_部门技能/产研中心/README.md"),
    template_file!("04_技能库/02_部门技能/人事中心/README.md", "04_技能库/02_部门技能/人事中心/README.md"),
    template_file!("04_技能库/02_部门技能/财务中心/README.md", "04_技能库/02_部门技能/财务中心/README.md"),
    template_file!("04_技能库/02_部门技能/运营中心/README.md", "04_技能库/02_部门技能/运营中心/README.md"),
    template_file!("04_技能库/02_部门技能/销售中心/README.md", "04_技能库/02_部门技能/销售中心/README.md"),
    template_file!("04_技能库/03_规范与模板/01_技能编写规范.md", "04_技能库/03_规范与模板/01_技能编写规范.md"),
    template_file!("04_技能库/03_规范与模板/02_技能模板.md", "04_技能库/03_规范与模板/02_技能模板.md"),
    template_file!("04_技能库/03_规范与模板/03_技能发布流程.md", "04_技能库/03_规范与模板/03_技能发布流程.md"),
    template_file!("04_技能库/03_规范与模板/README.md", "04_技能库/03_规范与模板/README.md"),
    template_file!("04_技能库/README.md", "04_技能库/README.md"),
    template_file!("05_工具与方法/README.md", "05_工具与方法/README.md"),
    template_file!("05_工具与方法/工具清单/README.md", "05_工具与方法/工具清单/README.md"),
    template_file!("05_工具与方法/最佳实践/README.md", "05_工具与方法/最佳实践/README.md"),
    template_file!("05_工具与方法/自动化/README.md", "05_工具与方法/自动化/README.md"),
    template_file!("05_工具与方法/踩坑记录/README.md", "05_工具与方法/踩坑记录/README.md"),
    template_file!("06_市场与情报/README.md", "06_市场与情报/README.md"),
    template_file!("06_市场与情报/客户洞察/README.md", "06_市场与情报/客户洞察/README.md"),
    template_file!("06_市场与情报/情报周报/README.md", "06_市场与情报/情报周报/README.md"),
    template_file!("06_市场与情报/竞品情报/README.md", "06_市场与情报/竞品情报/README.md"),
    template_file!("06_市场与情报/行业政策/README.md", "06_市场与情报/行业政策/README.md"),
    template_file!("07_公司制度/00_制度总览与修订记录.md", "07_公司制度/00_制度总览与修订记录.md"),
    template_file!("07_公司制度/01_员工手册/README.md", "07_公司制度/01_员工手册/README.md"),
    template_file!("07_公司制度/01_员工手册/员工手册.md", "07_公司制度/01_员工手册/员工手册.md"),
    template_file!("07_公司制度/01_员工手册/奖惩制度.md", "07_公司制度/01_员工手册/奖惩制度.md"),
    template_file!("07_公司制度/01_员工手册/离职管理制度.md", "07_公司制度/01_员工手册/离职管理制度.md"),
    template_file!("07_公司制度/01_员工手册/行为规范与办公礼仪.md", "07_公司制度/01_员工手册/行为规范与办公礼仪.md"),
    template_file!("07_公司制度/02_人事制度/README.md", "07_公司制度/02_人事制度/README.md"),
    template_file!("07_公司制度/02_人事制度/加班与调休制度.md", "07_公司制度/02_人事制度/加班与调休制度.md"),
    template_file!("07_公司制度/02_人事制度/培训与发展制度.md", "07_公司制度/02_人事制度/培训与发展制度.md"),
    template_file!("07_公司制度/02_人事制度/招聘与录用制度.md", "07_公司制度/02_人事制度/招聘与录用制度.md"),
    template_file!("07_公司制度/02_人事制度/绩效管理制度.md", "07_公司制度/02_人事制度/绩效管理制度.md"),
    template_file!("07_公司制度/02_人事制度/考勤与休假制度.md", "07_公司制度/02_人事制度/考勤与休假制度.md"),
    template_file!("07_公司制度/02_人事制度/试用期与转正制度.md", "07_公司制度/02_人事制度/试用期与转正制度.md"),
    template_file!("07_公司制度/03_财务制度/README.md", "07_公司制度/03_财务制度/README.md"),
    template_file!("07_公司制度/03_财务制度/付款与审批流程.md", "07_公司制度/03_财务制度/付款与审批流程.md"),
    template_file!("07_公司制度/03_财务制度/借款与备用金制度.md", "07_公司制度/03_财务制度/借款与备用金制度.md"),
    template_file!("07_公司制度/03_财务制度/发票与开票规范.md", "07_公司制度/03_财务制度/发票与开票规范.md"),
    template_file!("07_公司制度/03_财务制度/报销流程与标准.md", "07_公司制度/03_财务制度/报销流程与标准.md"),
    template_file!("07_公司制度/03_财务制度/预算与采购制度.md", "07_公司制度/03_财务制度/预算与采购制度.md"),
    template_file!("07_公司制度/04_行政制度/README.md", "07_公司制度/04_行政制度/README.md"),
    template_file!("07_公司制度/04_行政制度/会议与会议室管理.md", "07_公司制度/04_行政制度/会议与会议室管理.md"),
    template_file!("07_公司制度/04_行政制度/信息安全与设备使用.md", "07_公司制度/04_行政制度/信息安全与设备使用.md"),
    template_file!("07_公司制度/04_行政制度/办公用品与固定资产.md", "07_公司制度/04_行政制度/办公用品与固定资产.md"),
    template_file!("07_公司制度/04_行政制度/印章管理制度.md", "07_公司制度/04_行政制度/印章管理制度.md"),
    template_file!("07_公司制度/04_行政制度/差旅管理制度.md", "07_公司制度/04_行政制度/差旅管理制度.md"),
    template_file!("07_公司制度/04_行政制度/档案与资料管理制度.md", "07_公司制度/04_行政制度/档案与资料管理制度.md"),
    template_file!("07_公司制度/05_合规与对外/README.md", "07_公司制度/05_合规与对外/README.md"),
    template_file!("07_公司制度/05_合规与对外/保密制度.md", "07_公司制度/05_合规与对外/保密制度.md"),
    template_file!("07_公司制度/05_合规与对外/合同审批制度.md", "07_公司制度/05_合规与对外/合同审批制度.md"),
    template_file!("07_公司制度/05_合规与对外/对外宣传与广告合规.md", "07_公司制度/05_合规与对外/对外宣传与广告合规.md"),
    template_file!("07_公司制度/05_合规与对外/礼品与商务招待规范.md", "07_公司制度/05_合规与对外/礼品与商务招待规范.md"),
    template_file!("07_公司制度/06_表单与模板/README.md", "07_公司制度/06_表单与模板/README.md"),
    template_file!("07_公司制度/06_表单与模板/差旅申请单.md", "07_公司制度/06_表单与模板/差旅申请单.md"),
    template_file!("07_公司制度/06_表单与模板/报销单填写模板.md", "07_公司制度/06_表单与模板/报销单填写模板.md"),
    template_file!("07_公司制度/06_表单与模板/用章申请单.md", "07_公司制度/06_表单与模板/用章申请单.md"),
    template_file!("07_公司制度/06_表单与模板/表单索引.md", "07_公司制度/06_表单与模板/表单索引.md"),
    template_file!("07_公司制度/06_表单与模板/请假申请单.md", "07_公司制度/06_表单与模板/请假申请单.md"),
    template_file!("07_公司制度/06_表单与模板/采购申请单.md", "07_公司制度/06_表单与模板/采购申请单.md"),
    template_file!("07_公司制度/README.md", "07_公司制度/README.md"),
    template_file!("07_公司制度/_制度模板.md", "07_公司制度/_制度模板.md"),
    template_file!("08_收件箱/README.md", "08_收件箱/README.md"),
    template_file!("08_收件箱/_收件模板.md", "08_收件箱/_收件模板.md"),
    template_file!("08_收件箱/待归位/README.md", "08_收件箱/待归位/README.md"),
    template_file!("08_收件箱/待评审/README.md", "08_收件箱/待评审/README.md"),
];

/// Write the template under `content_root`, skipping any file that already
/// exists. Returns how many files were created.
pub fn seed_documents_template(content_root: &Path) -> std::io::Result<usize> {
    let mut written = 0;
    for file in TEMPLATE_FILES {
        let abs = content_root.join(file.rel_path);
        if abs.exists() {
            continue;
        }
        if let Some(parent) = abs.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&abs, file.body)?;
        written += 1;
    }
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_template_path_is_under_documents_and_unique() {
        let mut seen = std::collections::HashSet::new();
        for file in TEMPLATE_FILES {
            assert!(file.rel_path.starts_with("documents/"));
            assert!(file.rel_path.ends_with(".md"));
            assert!(seen.insert(file.rel_path), "duplicate: {}", file.rel_path);
            assert!(!file.body.trim().is_empty(), "empty: {}", file.rel_path);
        }
    }

    /// The directory skeleton: nine numbered top-level folders, in order.
    /// `00_入口与规则` opens with AGENTS.md (the library's single entry);
    /// every other top-level folder opens with a README.md.
    #[test]
    fn the_skeleton_is_the_agreed_nine_folders() {
        let mut top: Vec<&str> = TEMPLATE_FILES
            .iter()
            .filter_map(|f| f.rel_path.strip_prefix("documents/"))
            .filter_map(|p| p.split('/').next())
            .filter(|seg| !seg.ends_with(".md"))
            .collect();
        top.sort_unstable();
        top.dedup();
        let expected = [
            "00_入口与规则",
            "01_公司资产与品牌",
            "02_产品与服务",
            "03_部门知识",
            "04_技能库",
            "05_工具与方法",
            "06_市场与情报",
            "07_公司制度",
            "08_收件箱",
        ];
        assert_eq!(top.len(), expected.len(), "unexpected top-level folders: {top:?}");
        for name in expected {
            assert!(top.contains(&name), "missing folder: {name}");
        }
        assert!(TEMPLATE_FILES
            .iter()
            .any(|f| f.rel_path == "documents/00_入口与规则/AGENTS.md"));
        for folder in expected.iter().filter(|f| **f != "00_入口与规则") {
            let intro = format!("documents/{folder}/README.md");
            assert!(
                TEMPLATE_FILES.iter().any(|f| f.rel_path == intro),
                "missing intro: {intro}"
            );
        }
    }

    #[test]
    fn nothing_in_the_template_touches_the_knowledge_root() {
        for file in TEMPLATE_FILES {
            assert!(!file.rel_path.starts_with("knowledge/"));
        }
    }

    #[test]
    fn seeding_writes_every_file_and_creates_the_folders() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("documents")).unwrap();

        let written = seed_documents_template(root).unwrap();
        assert_eq!(written, TEMPLATE_FILES.len());
        for file in TEMPLATE_FILES {
            let abs = root.join(file.rel_path);
            assert!(abs.is_file(), "missing {}", file.rel_path);
            assert_eq!(std::fs::read_to_string(&abs).unwrap(), file.body);
        }
    }

    #[test]
    fn seeding_never_overwrites_an_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("documents")).unwrap();

        seed_documents_template(root).unwrap();

        // The user edits one file and deletes another; a second seed must not
        // clobber the edit. Only the missing file is written again.
        let edited = root.join("documents/00_入口与规则/AGENTS.md");
        std::fs::write(&edited, "我们的内容\n").unwrap();
        let deleted = root.join("documents/07_公司制度/README.md");
        std::fs::remove_file(&deleted).unwrap();

        let written = seed_documents_template(root).unwrap();
        assert_eq!(written, 1);
        assert_eq!(std::fs::read_to_string(&edited).unwrap(), "我们的内容\n");
        assert!(deleted.is_file());
    }

    #[test]
    fn seeding_leaves_unrelated_documents_alone() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("documents/已有资料")).unwrap();
        let existing = root.join("documents/已有资料/制度.md");
        std::fs::write(&existing, "old\n").unwrap();

        seed_documents_template(root).unwrap();
        assert_eq!(std::fs::read_to_string(&existing).unwrap(), "old\n");
    }
}
