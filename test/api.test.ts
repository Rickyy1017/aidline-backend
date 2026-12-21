    await indexCampaign(withoutProof, [
      events.created(1n, withoutProof.creator),
      events.released(1n, 0, 100n, 'ipfs://not-yet-uploaded'),
    ]);

    const all = (await app.inject({ url: '/releases?limit=10' })).json();
    expect(all.items).toHaveLength(2);
    expect(all.items[0]).toMatchObject({
      campaignId: '1',
      proof: null,
      verifierName: 'Red Relief Network',
    });
    expect(all.items[1]).toMatchObject({
      campaignId: '0',
      index: 0,
      amount: '300',
      verifierName: 'Red Relief Network',
      proof: { id: proofId, note: proofNote, files: [expect.objectContaining({ url: proofFile })] },
    });

    const page = (await app.inject({ url: '/releases?limit=1&offset=1' })).json();
    expect(page.items).toEqual([expect.objectContaining({ campaignId: '0' })]);
  });

  it('serves /openapi.json describing every route', async () => {
    const res = await app.inject({ url: '/openapi.json' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/json/);

    const spec = res.json();
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.info.title).toBe('Aidline API');

    // Verify key routes are present in the spec
    const paths = Object.keys(spec.paths ?? {});
    expect(paths).toContain('/health');
    expect(paths).toContain('/campaigns');
    expect(paths.some((p) => p.includes('/campaigns/{id}/refunds'))).toBe(true);
    expect(paths.some((p) => p.includes('/campaigns/{id}/donations'))).toBe(true);
  });

  it('reports the package.json version in /openapi.json', async () => {
    const spec = (await app.inject({ url: '/openapi.json' })).json();
    expect(spec.info.version).toBe(pkg.version);
  });

  it('serves /docs as HTML', async () => {
    const res = await app.inject({ url: '/docs' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/html/);
  });
});
