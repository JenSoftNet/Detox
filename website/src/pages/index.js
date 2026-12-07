import React from 'react';
import Layout from '@theme/Layout';
import HomepageHeader from '@site/src/components/Homepage/Header/HomepageHeader';
import HomepageFeatures from '@site/src/components/Homepage/Features/HomepageFeatures';

const Home = () => {
  return (
    <Layout>
      <HomepageHeader />
      <main>
        <HomepageFeatures />
      </main>
    </Layout>
  );
};

export default Home;
