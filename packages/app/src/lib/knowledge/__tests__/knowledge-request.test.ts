import { describe, expect, it } from 'vitest'
import { knowledgeRequestMetadata, requestsKnowledge } from '@/lib/knowledge/knowledge-request'

describe('requestsKnowledge', () => {
  it.each(['@知识库 年假怎么请', '年假怎么请 @知识库', '@知识库年假', '@Knowledge leave policy', 'see\n@knowledge, please'])(
    'accepts %s',
    (text) => expect(requestsKnowledge(text)).toBe(true),
  )
  it.each(['知识库怎么用', 'mail me@knowledge.com', '@knowledge.com', '@knowledgebase', 'a@知识库'])(
    'ignores %s',
    (text) => expect(requestsKnowledge(text)).toBe(false),
  )
  it('adds metadata only when asked', () => {
    expect(knowledgeRequestMetadata('@知识库 x')).toEqual({ knowledge: { requested: true } })
    expect(knowledgeRequestMetadata('x')).toEqual({})
  })
})
