import { describe, expect, it } from 'vitest'
import { githubAccountLabel, normalizeGithubHost } from './GithubHostForm'

describe('normalizeGithubHost', () => {
  it('takes github.com and GitHub Enterprise ghe.com hosts, as typed', () => {
    expect(normalizeGithubHost('github.com')).toBe('github.com')
    expect(normalizeGithubHost(' Contoso.GHE.com ')).toBe('contoso.ghe.com')
    expect(normalizeGithubHost('https://contoso-eu.ghe.com/')).toBe('contoso-eu.ghe.com')
  })

  it('refuses other hosts, so a GitHub token never goes anywhere else', () => {
    for (const bad of [
      '',
      'ghe.com',
      '.ghe.com',
      'a.b.ghe.com',
      '-contoso.ghe.com',
      'contoso-.ghe.com',
      'contoso.ghe.com.evil.example',
      'github.com.evil.example',
      'http://contoso.ghe.com',
      'contoso.ghe.com/path',
      'ghe.contoso.com'
    ]) {
      expect(normalizeGithubHost(bad), bad).toBeNull()
    }
  })
})

describe('githubAccountLabel', () => {
  it('names the host only when it isn’t github.com', () => {
    expect(githubAccountLabel({ login: 'octo', host: 'github.com' })).toBe('octo')
    expect(githubAccountLabel({ login: 'octo', host: 'contoso.ghe.com' })).toBe(
      'octo (contoso.ghe.com)'
    )
  })
})
